/**
 * GBRA-435 PR 1: gbrain setup openclaw --skill-loading resolve|shadow|off and
 * the generated gbrain-skill-resolver plugin (src/core/setup/openclaw-skill-plugin.ts,
 * openclaw-skill-plugin-code.ts), plus gbrain skills pin (skill-pins.ts).
 *
 * Protects: a failed or partial OpenClaw install never exits 0
 * (skill_resolver_plugin_not_installed, exit 3, with the commands still to
 * run); a mode flip or a pin change runs no OpenClaw command (state file
 * only, so nothing reloads); pins are validated against the catalog, never
 * render an unknown name, are never also suggested, and survive --skill-loading
 * off; the plugin under Node injects the pinned block and up to 3 suggestions
 * on live turns, nothing on shadow, internal or off turns, commits a retried
 * turn once, refuses a library writable by others, gives up on a stuck worker
 * within the deadline and logs each miss; a catalog over 200 skills (by its
 * receipt) gets the 100 ms warm deadline and a smaller one keeps 50 ms; a
 * brainless home stays brainless.
 * PR 2: a skill OpenClaw hides from the agent's model, or does not list, is
 * excluded and never suggested; a failed list or one naming none of the
 * catalog filters nothing.
 * Every skill source OpenClaw loads (extra dirs, bundled, workspace) is
 * indexed with OpenClaw's precedence, from the gateway's skills.status or the
 * CLI fallback; the state names roots, paths and the gbrain home; a read of a
 * SKILL.md path or a dispatched skills_read counts once with its source and
 * session class; workspaceOnly leads with skills_read for a skill outside the
 * workspace; doctor reads "listing off, resolver live".
 *
 * Session classes and the session-start brief live in
 * openclaw-skill-plugin-session-classes.serial.test.ts and
 * openclaw-skill-plugin-session-state.serial.test.ts (split so each file stays
 * well under the serial lane's 300 s per-file timeout). Shared fixture:
 * test/helpers/openclaw-skill-plugin-fixture.ts.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { openclawCatalogName } from '../src/core/setup/openclaw-skill-plugin.ts';
import { runOpenclawCli } from '../src/core/setup/openclaw-turn-plugin.ts';
import { OPENCLAW_ASYNC_RELOAD_PLUGIN_VERSION, OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION, OPENCLAW_ROUTER_PLUGIN_VERSION, OPENCLAW_SKILL_PLUGIN_CODE_VERSION } from '../src/core/setup/openclaw-skill-plugin-code.ts';
import { SEND_GUARD_LIST, SEND_GUARD_LIST_DIGEST } from '../src/core/setup/openclaw-send-guard.ts';
import { LARGE_CATALOG_DEADLINE_MS, LARGE_CATALOG_SKILLS, WARM_DEADLINE_MS } from '../src/core/skills/resolver/limits.ts';
import { NODE, cleanupBoxes, type Box, skill, box, setup, expectExit, calls, gbrainHome, statePath, pluginDir, readState, OWNER, WITHDRAWN, CONVERSATION, drive, logLines } from './helpers/openclaw-skill-plugin-fixture.ts';

setDefaultTimeout(120_000);
afterAll(cleanupBoxes);

describe.skipIf(!NODE)('gbrain setup openclaw --skill-loading', () => {
  test('a --skill-loading re-run that changes nothing runs none of the per-turn rule plugin\'s openclaw commands', async () => {
    const b = box();
    const turnCalls = () => (existsSync(b.calls) ? readFileSync(b.calls, 'utf8').trim().split('\n').filter((l) => l.includes('gbrain-turn-rule')) : []);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const first = turnCalls();
    expect(first.slice(0, 3).map((l) => l.split(' ').slice(0, 2).join(' '))).toEqual(['plugins install', 'plugins enable', 'config set']);
    const all = readFileSync(b.calls, 'utf8');
    const again = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(again, 0);
    expect(turnCalls()).toEqual(first);
    expect(again.doc.turn_hook).toMatchObject({ action: 'keep', unchanged: true });
    expect(again.doc.turn_hook_check).toBeUndefined();
    expect(readFileSync(b.calls, 'utf8').slice(all.length).split('\n').filter((l) => l && !l.startsWith('skills list') && !l.startsWith('gateway call skills.status'))).toEqual([]);
  });

  test('loading the entry file alone, as openclaw plugins inspect --runtime does from a copy without worker.js, logs no worker crash', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const copy = join(b.root, 'capture');
    mkdirSync(copy);
    writeFileSync(join(copy, 'index.js'), readFileSync(join(pluginDir(b), 'index.js'), 'utf8'));
    const script = "import(process.argv[1]).then((m) => { m.default.register({ on() {} }); setTimeout(() => process.exit(0), 1500) });";
    const r = Bun.spawnSync([NODE!, '--input-type', 'module', '-e', script, join(copy, 'index.js')], { env: { PATH: b.env.PATH!, HOME: b.home }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    expect(existsSync(dir) ? logLines(b).filter((l) => l.code === 'skill_resolver_worker_crash') : []).toEqual([]);
  });

  test('a discovery load from a copy OpenClaw deletes right after register (its tool-discovery capture at gateway start) starts no worker and logs no worker crash (GST-4030)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const crashes = () => (existsSync(join(gbrainHome(b), 'skill-index', 'logs')) ? logLines(b).filter((l) => l.code === 'skill_resolver_worker_crash') : []);
    for (const mode of ['tool-discovery', 'discovery', 'cli-metadata']) {
      const copy = join(b.root, 'capture-' + mode);
      mkdirSync(copy);
      for (const f of ['index.js', 'worker.js']) writeFileSync(join(copy, f), readFileSync(join(pluginDir(b), f), 'utf8'));
      const script = "import { rmSync } from 'node:fs'; const [entry, dir, mode] = process.argv.slice(1); import(entry).then((m) => { m.default.register({ on() {}, registrationMode: mode }); rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 1500) });";
      const r = Bun.spawnSync([NODE!, '--input-type', 'module', '-e', script, join(copy, 'index.js'), copy, mode], { env: { PATH: b.env.PATH!, HOME: b.home }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect([mode, crashes()]).toEqual([mode, []]);
    }
  });

  test('shadow installs once; a flip to live runs no OpenClaw command and keeps the plugin files', async () => {
    const b = box();
    const first = await setup(b, ['--skill-loading', 'shadow']);
    expectExit(first, 0);
    expect(first.resolver.error).toBeUndefined();
    expect(first.resolver.steps.map((s: any) => s.step)).toEqual(['catalog', 'library', 'state', 'plugin', 'install', 'verify', 'self-test']);
    expect(calls(b)).toEqual([
      'plugins install --link ' + pluginDir(b) + ' --force --accept-capabilities',
      'plugins enable gbrain-skill-resolver',
      'config set plugins.entries.gbrain-skill-resolver.hooks.allowConversationAccess true',
      'plugins inspect gbrain-skill-resolver --runtime --json',
    ]);
    expect(readState(b).agents.main).toMatchObject({ mode: 'shadow', catalog: 'openclaw-main', top_k: 3, min_match: 'description', live_fraction: 1, pins_route: 'system' });
    expect(readFileSync(statePath(b), 'utf8')).not.toContain('.mjs');
    const index = readFileSync(join(pluginDir(b), 'index.js'), 'utf8');
    const before = calls(b).length;
    const flip = await setup(b, ['--skill-loading', 'resolve', '--live-fraction', '0.5']);
    expectExit(flip, 0);
    expect(calls(b).length).toBe(before);
    expect(flip.resolver.steps.find((s: any) => s.step === 'install')).toMatchObject({ action: 'skip' });
    expect(readFileSync(join(pluginDir(b), 'index.js'), 'utf8')).toBe(index);
    expect(readState(b).agents.main).toMatchObject({ mode: 'live', live_fraction: 0.5 });
    expect((Bun.spawnSync(['stat', '-c', '%a', statePath(b)]).stdout.toString().trim())).toBe('600');
  });

  test('no openclaw on PATH: exit 3, skill_resolver_plugin_not_installed, the commands still to run', async () => {
    const b = box({ openclaw: false });
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 3);
    expect(r.resolver.error.code).toBe('skill_resolver_plugin_not_installed');
    expect(r.resolver.error.commands).toHaveLength(3);
    expect(r.resolver.error.recovery).toContain('0 of 3 commands ran');
    expect(existsSync(join(pluginDir(b), 'index.js'))).toBe(true);
    expect(existsSync(statePath(b))).toBe(true);
  });

  test('a failed openclaw step: exit 3 naming it, with only the remaining commands', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], { FAIL_STEP: 'plugins enable' });
    expectExit(r, 3);
    expect(r.resolver.error.code).toBe('skill_resolver_plugin_not_installed');
    expect(r.resolver.error.message).toContain('boom: plugins enable failed');
    expect(r.resolver.error.commands).toEqual(['openclaw plugins enable gbrain-skill-resolver', 'openclaw config set plugins.entries.gbrain-skill-resolver.hooks.allowConversationAccess true'].map((c) => join(b.root, 'bin') + '/' + c));
    expect(r.resolver.error.recovery).toContain('1 of 3 commands ran');
  });

  test('an openclaw call killed at its timeout says so, so the refusal names the stall', () => {
    const hung = runOpenclawCli(['sh', '-c', 'echo started; exec sleep 5'], 500); // pregate-literal: LARGE_CATALOG_SKILLS=500 CLI timeout in ms, unrelated to catalog threshold
    expect(hung).toMatchObject({ ok: false, stdout: 'started\n' });
    expect(hung.output.split('\n').at(-1)).toBe('timed out after 0.5 s');
    expect(runOpenclawCli(['sh', '-c', 'echo done'], 5_000)).toEqual({ ok: true, output: 'done', stdout: 'done\n' });
  });

  test('plugins inspect not showing it loaded: exit 3, never success', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], { INSPECT_BROKEN: '1' });
    expectExit(r, 3);
    expect(r.resolver.error.code).toBe('skill_resolver_plugin_not_installed');
  });

  test('lane settings come from core: a min_match only the plugin accepted refuses setup, and skills.resolver.pinned is never suggested', async () => {
    const bad = box();
    mkdirSync(gbrainHome(bad), { recursive: true });
    writeFileSync(join(gbrainHome(bad), 'config.json'), JSON.stringify({ skills: { resolver: { per_harness: { openclaw: { min_match: 'none' } } } } }));
    const refused = await setup(bad, ['--skill-loading', 'resolve']);
    expect(refused.resolver.error.code).toBe('skill_resolver_config_invalid');
    expect(refused.exitCode).not.toBe(0);
    expect(existsSync(statePath(bad))).toBe(false);
    expect(calls(bad)).toEqual([]);

    const b = box();
    mkdirSync(gbrainHome(b), { recursive: true });
    writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({ skills: { resolver: { pinned: ['email-triage'], per_harness: { openclaw: { top_k: 2 } } } } }));
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main).toMatchObject({ top_k: 2, min_match: 'description', exclude_ids: ['email-triage'] });
    const out = drive(b, [['turn', { text: 'deploy the service to production and triage the email inbox' }]]);
    expect(out[0].appendContext).toContain('deploy-service');
    expect(out[0].appendContext).not.toContain('email-triage');
  });

  test('skills.resolver.top_gate reaches the plugin: a gate of 100 empties the block, and a gate of 0 (the opt-out) is kept and shows a weak match the default gate hides', async () => {
    const b = box();
    mkdirSync(gbrainHome(b), { recursive: true });
    writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({ skills: { resolver: { per_harness: { openclaw: { top_gate: 100 } } } } }));
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main).toMatchObject({ top_gate: 100 });
    const out = drive(b, [['turn', { text: 'deploy the service to production' }]]);
    expect(out[0]?.appendContext ?? '').not.toContain('deploy-service');

    const off = box();
    mkdirSync(gbrainHome(off), { recursive: true });
    writeFileSync(join(gbrainHome(off), 'config.json'), JSON.stringify({ skills: { resolver: { top_gate: 0 } } }));
    expectExit(await setup(off, ['--skill-loading', 'resolve']), 0);
    expect(readState(off).agents.main).toMatchObject({ top_gate: 0 });
    const weak = 'what runs in production today';
    const shown = drive(off, [['turn', { text: weak }]]);
    expect(shown[0]?.appendContext ?? '').toContain('deploy-service');

    const dflt = box();
    expectExit(await setup(dflt, ['--skill-loading', 'resolve']), 0);
    expect(readState(dflt).agents.main.top_gate).toBeUndefined();
    const gated = drive(dflt, [['turn', { text: weak }]]);
    expect(gated[0]?.appendContext ?? '').not.toContain('deploy-service');
  });

  test('the setup self-test checks that a turn resolves, not that it beats a live turn\'s deadline (a slow machine still installs)', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '1' });
    expectExit(r, 0);
    expect(r.resolver.steps.map((s: { step: string }) => s.step)).toContain('self-test');
  });

  test('--dry-run writes nothing', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve', '--dry-run']);
    expectExit(r, 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(pluginDir(b))).toBe(false);
    expect(calls(b)).toEqual([]);
  });

  test('a brainless home stays brainless', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const cfg = existsSync(join(gbrainHome(b), 'config.json')) ? JSON.parse(readFileSync(join(gbrainHome(b), 'config.json'), 'utf8')) : {};
    expect(cfg.engine).toBeUndefined();
    expect(cfg.database_url).toBeUndefined();
  });
});

describe.skipIf(!NODE)('the OpenClaw eligibility filter', () => {
  const listed = (b: Box, skills: object[]) => { const f = join(b.root, 'skills-list.json'); writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills })); return { SKILLS_LIST_JSON: f }; };

  test('a skill OpenClaw hides from the agent, or does not list, goes into exclude_ids and is never suggested', async () => {
    const b = box();
    const env = listed(b, [
      { name: 'deploy-service', eligible: true, disabled: false, blockedByAgentFilter: false },
      { name: 'email-triage', eligible: true, disabled: false, blockedByAgentFilter: true, modelVisible: false },
      { name: 'weather', eligible: false, modelVisible: false },
    ]);
    const r = await setup(b, ['--skill-loading', 'resolve'], env);
    expectExit(r, 0);
    expect([...readState(b).agents.main.exclude_ids].sort()).toEqual(['calendar-sync', 'email-triage']);
    expect(r.resolver.agents[0]).toMatchObject({ id: 'main', skills: 1 });
    const notes = r.resolver.notes.join('\n');
    expect(notes).toContain('hides from this agent' + "'" + 's model');
    expect(notes).toContain('email-triage');
    expect(notes).toMatch(/does not list 1 of openclaw-main's skills.*calendar-sync.*skill_resolver_host_load_cut/);
    const out = drive(b, [['turn', { text: 'deploy the service to production, triage the email inbox and sync the calendar' }]]);
    expect(out[0].appendContext).toContain('deploy-service');
    expect(out[0].appendContext).not.toContain('email-triage');
    expect(out[0].appendContext).not.toContain('calendar-sync');
  });

  test('OpenClaw writing to stderr does not turn a successful list into a failed one', async () => {
    const b = box();
    const env = { ...listed(b, [
      { name: 'deploy-service', eligible: true, modelVisible: true },
      { name: 'email-triage', eligible: true, modelVisible: false },
    ]), SKILLS_LIST_STDERR: '[openclaw] Compile cache unavailable; continuing without it.' };
    const r = await setup(b, ['--skill-loading', 'resolve'], env);
    expectExit(r, 0);
    expect([...readState(b).agents.main.exclude_ids].sort()).toEqual(['calendar-sync', 'email-triage']);
    const notes = r.resolver.notes.join('\n');
    expect(notes).not.toContain('failed, so skills OpenClaw hides');
    expect(notes).toContain('skill_resolver_host_load_cut');
  });

  test('a list naming none of the catalog' + "'" + 's skills filters nothing and says so', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], listed(b, [{ name: 'weather', eligible: true, modelVisible: true }]));
    expectExit(r, 0);
    expect(readState(b).agents.main.exclude_ids).toEqual([]);
    expect(r.resolver.agents[0].skills).toBe(3);
    expect(r.resolver.notes.join('\n')).toContain('lists none of openclaw-main' + "'" + 's skills for this agent, so the catalog was not filtered');
  });

  test('when OpenClaw does not answer, a refresh keeps the skills it hid last time out of suggestions and pins', async () => {
    const b = box();
    const env = listed(b, ['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, eligible: true, modelVisible: name !== 'email-triage' })));
    expectExit(await setup(b, ['--skill-loading', 'resolve'], env), 0);
    expect(readState(b).agents.main.exclude_ids).toEqual(['email-triage']);
    expect((await runCli(['skills', 'pin', 'add', 'email-triage', '--catalog', 'openclaw-main'], { env: b.env })).exitCode).toBe(0);
    expect(readState(b).agents.main.pinned_ids).toEqual([]);
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 0);
    expect(readState(b).agents.main).toMatchObject({ exclude_ids: ['email-triage'], host_hidden: ['email-triage'], pinned_ids: [] });
    expect(r.resolver.notes.join('\n')).toContain('OpenClaw did not answer, so the 1 skill(s) it hid from this agent last time stay hidden: email-triage');
    expect((await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main'], { env: b.env })).exitCode).toBe(0);
    expect(readState(b).agents.main.pinned_ids).toEqual(['deploy-service']);
    const out = drive(b, [['turn', { text: 'triage the email inbox' }]]);
    expect(JSON.stringify(out[0] ?? {})).not.toContain('email-triage');
  });

  test('a failed list, or no openclaw on PATH, filters nothing', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 0);
    expect(readState(b).agents.main.exclude_ids).toEqual([]);
    expect(r.resolver.notes.join('\n')).toContain('--agent main' + String.fromCharCode(96) + ' failed, so skills OpenClaw hides from this agent were not filtered');
    const none = box({ openclaw: false });
    expectExit(await setup(none, ['--skill-loading', 'resolve']), 3);
    expect(readState(none).agents.main.exclude_ids).toEqual([]);
  });
});

describe.skipIf(!NODE)('every skill source OpenClaw loads', () => {
  const ws = (b: Box) => join(b.state, 'workspace', 'skills');
  /** An extra dir (skills.load.extraDirs) holding a new skill and an older copy of a workspace skill, and a bundled root outside both. */
  function sources(b: Box, cfg: Record<string, unknown> = {}): { extra: string; bundled: string } {
    const extra = join(b.root, 'extra'), bundled = join(b.root, 'oc-pkg', 'skills');
    skill(extra, 'invoice-maker', 'Use when you create and send a customer invoice');
    skill(extra, 'deploy-service', 'An older extra copy of the deploy skill');
    skill(bundled, 'weather-report', 'Use when you check the weather forecast');
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [extra] } }, ...cfg }));
    return { extra, bundled };
  }
  const entry = (name: string, source: string, filePath: string) => ({ name, source, filePath, baseDir: join(filePath, '..'), eligible: true, modelVisible: true });
  function status(b: Box, skills: object[]): Record<string, string> {
    const f = join(b.root, 'status.json');
    writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), managedSkillsDir: join(b.state, 'skills'), agentId: 'main', skills }));
    return { SKILLS_STATUS_JSON: f };
  }
  const hostEntries = (b: Box, s: { extra: string; bundled: string }, deployFrom = ws(b)) => [
    entry('deploy-service', deployFrom === ws(b) ? 'openclaw-workspace' : 'openclaw-extra', join(deployFrom, 'deploy-service', 'SKILL.md')),
    ...['email-triage', 'calendar-sync'].map((n) => entry(n, 'openclaw-workspace', join(ws(b), n, 'SKILL.md'))),
    entry('invoice-maker', 'openclaw-extra', join(s.extra, 'invoice-maker', 'SKILL.md')),
    entry('weather-report', 'openclaw-bundled', join(s.bundled, 'weather-report', 'SKILL.md')),
  ];

  test("the gateway's skills.status: extra and bundled skills are indexed, OpenClaw's precedence keeps the workspace copy, and the state records roots, paths and the gbrain home", async () => {
    const b = box();
    const s = sources(b);
    const r = await setup(b, ['--skill-loading', 'resolve'], status(b, hostEntries(b, s)));
    expectExit(r, 0);
    const st = readState(b);
    expect(st.gbrain_home).toBe(gbrainHome(b));
    const a = st.agents.main;
    expect(a.skill_roots.map((x: any) => x.source)).toEqual(['openclaw-workspace', 'openclaw-bundled', 'openclaw-extra']);
    expect(a.skill_dirs).toEqual(a.skill_roots.map((x: any) => x.dir));
    expect(a.skill_files['deploy-service']).toBe(realpathSync(join(ws(b), 'deploy-service', 'SKILL.md')));
    expect(a.skill_files['invoice-maker']).toBe(realpathSync(join(s.extra, 'invoice-maker', 'SKILL.md')));
    expect(a.exclude_ids).toEqual([]);
    expect(r.resolver.agents[0]).toMatchObject({ skills: 5, sources: { 'openclaw-workspace': 3, 'openclaw-bundled': 1, 'openclaw-extra': 1 } });
    const made = readFileSync(b.calls, 'utf8');
    expect(made).toContain('gateway call skills.status --params {"agentId":"main"} --json');
    expect(made).not.toContain('skills info');
    expect(drive(b, [['turn', { text: 'create and send a customer invoice' }]])[0].appendContext).toContain('invoice-maker');
  });

  test('without a gateway: skills list, plus one skills info for a source whose folder is unknown; extraDirs need none', async () => {
    const b = box();
    const s = sources(b);
    skill(s.bundled, 'sun-dial', 'Use when you read a sundial');
    const listF = join(b.root, 'list.json');
    writeFileSync(listF, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), managedSkillsDir: join(b.state, 'skills'), skills: [
      ...['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, source: 'openclaw-workspace', modelVisible: true })),
      { name: 'invoice-maker', source: 'openclaw-extra', modelVisible: true }, { name: 'weather-report', source: 'openclaw-bundled', modelVisible: true }, { name: 'sun-dial', source: 'openclaw-bundled', modelVisible: true },
    ] }));
    const info = join(b.root, 'info');
    mkdirSync(info);
    writeFileSync(join(info, 'weather-report.json'), JSON.stringify({ name: 'weather-report', source: 'openclaw-bundled', filePath: join(s.bundled, 'weather-report', 'SKILL.md') }));
    const r = await setup(b, ['--skill-loading', 'resolve'], { SKILLS_LIST_JSON: listF, SKILLS_INFO_DIR: info });
    expectExit(r, 0);
    const a = readState(b).agents.main;
    expect(a.skill_roots.map((x: any) => x.source)).toEqual(['openclaw-workspace', 'openclaw-bundled', 'openclaw-extra']);
    expect(Object.keys(a.skill_files).sort()).toEqual(['calendar-sync', 'deploy-service', 'email-triage', 'invoice-maker', 'sun-dial', 'weather-report']);
    expect(readFileSync(b.calls, 'utf8').split('\n').filter((l) => l.startsWith('skills info'))).toEqual(['skills info weather-report --json --agent main']);
  });

  test('a skill folder symlinked into the workspace (gstack-style install) is the copy OpenClaw loads, so it stays suggestible', async () => {
    const b = box();
    const s = sources(b);
    const checkout = join(b.root, 'checkout');
    skill(checkout, 'notes-sync', 'Use when you sync meeting notes to the shared drive');
    symlinkSync(join(checkout, 'notes-sync'), join(ws(b), 'notes-sync'));
    const r = await setup(b, ['--skill-loading', 'resolve'], status(b, [...hostEntries(b, s), entry('notes-sync', 'openclaw-workspace', realpathSync(join(checkout, 'notes-sync', 'SKILL.md')))]));
    expectExit(r, 0);
    const a = readState(b).agents.main;
    expect(a.exclude_ids).toEqual([]);
    expect(drive(b, [['turn', { text: 'sync meeting notes to the shared drive' }]])[0].appendContext).toContain('notes-sync');
  });

  test('a skill whose loaded copy is not the one the catalog holds is never suggested, and setup says so', async () => {
    const b = box();
    const s = sources(b);
    const r = await setup(b, ['--skill-loading', 'resolve'], status(b, hostEntries(b, s, s.extra)));
    expectExit(r, 0);
    expect(readState(b).agents.main.exclude_ids).toEqual(['deploy-service']);
    expect(r.resolver.notes.join('\n')).toContain('OpenClaw loads a different copy than openclaw-main holds');
  });

  test('a read of a catalog SKILL.md path counts as a read of that skill, a dispatched call counts once, and every line names the session class and the source', async () => {
    const b = box();
    sources(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const path = readState(b).agents.main.skill_files['invoice-maker'];
    drive(b, [
      ['turn', { text: 'create and send a customer invoice', session: 'agent:main:r1' }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'read', params: { path }, runId: 'r1', toolCallId: 'call_1' } }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'skills_read', params: { name: 'deploy-service' }, runId: 'r1', toolCallId: 'tool_call:call_2:skills_read:1' } }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'dispatch_action', params: { id: 'skills_read', args: { name: 'deploy-service' } }, runId: 'r1', toolCallId: 'call_2' } }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'dispatch_action', params: { id: 'read', args: { path: join(b.root, 'notes.md') } }, runId: 'r1', toolCallId: 'call_3' } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r2', ctx: { memoryAudience: { kind: 'owner-private', agentId: 'main' } } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r3', ctx: { memoryAudience: { kind: 'conversation', agentId: 'main', sessionKey: 'agent:main:r3', sessionId: 's3' }, channelContext: { chat: { id: '1', type: 'supergroup' } } } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r4', provenance: 'inter_session' }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r5', ctx: { trigger: 'event' } }],
    ], undefined, { DRIVE_LOG_LINES: '7' });
    const lines = logLines(b);
    expect(lines.find((l) => l.outcome === 'suggested')).toMatchObject({ suggested: ['invoice-maker'], sources: ['openclaw-extra'], session_class: 'unknown' });
    expect(lines.filter((l) => l.outcome === 'read').map((l) => [l.skill, l.tool, l.via, l.source, l.suggested, l.session_class])).toEqual([
      ['invoice-maker', 'read', 'direct', 'openclaw-extra', true, 'unknown'],
      ['deploy-service', 'skills_read', 'dispatch', 'openclaw-workspace', false, 'unknown'],
    ]);
    expect(lines.filter((l) => l.outcome !== 'read').slice(1).map((l) => l.session_class)).toEqual(['owner', 'group', 'relay', 'webhook']);
    expect(JSON.stringify(lines)).not.toContain('customer invoice');
  });

  test('an agent kept to its workspace (tools.fs.workspaceOnly) gets skills_read first for a skill outside it, and the path first for one inside', async () => {
    const b = box();
    sources(b, { tools: { fs: { workspaceOnly: true } } });
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main).toMatchObject({ path_reads: 'workspace', workspace_dir: realpathSync(join(b.state, 'workspace')) });
    const out = drive(b, [['turn', { text: 'create and send a customer invoice', session: 'agent:main:w1' }], ['turn', { text: 'triage the email inbox', session: 'agent:main:w2' }]]);
    expect(out[0].appendContext).toContain('invoice-maker');
    expect(out[0].appendContext).toContain('Load: skills_read({name})');
    expect(out[1].appendContext).toContain('email-triage');
    expect(out[1].appendContext).toContain('Load: read(path); else skills_read({name})');
    expect((await runCli(['skills', 'pin', 'add', 'invoice-maker', '--catalog', 'openclaw-main'], { env: b.env })).exitCode).toBe(0);
    const pinned = readState(b).agents.main.pinned_block;
    expect(pinned).toContain('Load: skills_read({name})');
    expect(pinned).not.toContain('read(path)');
  });

  test('listing off (maxSkillsPromptChars 0) with the resolver live: doctor reads "listing off, resolver live", splits counts by session class and source, names the gbrain home, and a load cut a path read still reaches does not warn', async () => {
    const b = box();
    sources(b, { agents: { entries: { main: { skillsLimits: { maxSkillsPromptChars: 0 } } } } });
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--require-owner-sender']), 0);
    const path = readState(b).agents.main.skill_files['invoice-maker'];
    drive(b, [['turn', { text: 'create and send a customer invoice', session: 'agent:main:d1' }], ['tool', { session: 'agent:main:d1', event: { toolName: 'read', params: { path }, runId: 'd1', toolCallId: 'call_1' } }]], undefined, { DRIVE_LOG_LINES: '2' });
    const listF = join(b.root, 'list.json');
    writeFileSync(listF, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills: ['deploy-service', 'calendar-sync', 'invoice-maker'].map((name) => ({ name, modelVisible: true })) }));
    const r = await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, SKILLS_LIST_JSON: listF } });
    const check = JSON.parse(r.stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(check.status).toBe('ok');
    expect(check.message).toContain('listing off, resolver live');
    const oc = check.details.openclaw;
    expect(oc.gbrain_home).toBe(gbrainHome(b));
    expect(oc.agents[0]).toMatchObject({ id: 'main', listing: 'off', path_reads: 'any', verdict: 'listing off, resolver live', host: { cut: ['email-triage'] } });
    expect(oc.recent.by_source['openclaw-extra']).toEqual({ suggested: 1, would_suggest: 0, reads: 1, reads_of_suggested: 1 });
    expect(oc.recent.by_session_class.unknown).toMatchObject({ turns: 1, suggested: 1, reads: 1, reads_of_suggested: 1 });
    expect(oc.recent.by_audience).toEqual({ unknown: 1 });
  });

  test('when OpenClaw does not answer, a refresh keeps the skill roots it reported last time instead of dropping their skills', async () => {
    const b = box();
    const s = sources(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve'], status(b, hostEntries(b, s))), 0);
    expect(readState(b).agents.main.skill_roots).toContainEqual({ dir: realpathSync(s.bundled), source: 'openclaw-bundled' });
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 0);
    const st = readState(b).agents.main;
    expect(st.skill_roots).toContainEqual({ dir: realpathSync(s.bundled), source: 'openclaw-bundled' });
    expect(Object.keys(st.skill_files)).toContain('weather-report');
    expect(r.resolver.notes.join('\n')).toContain('OpenClaw did not answer, so the 1 skill root(s) it reported last time (openclaw-bundled) were kept');
  });
});

describe.skipIf(!NODE)('gbrain skills pin', () => {
  test('validates against the catalog, updates the plugin state hot, and survives --skill-loading off', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const before = calls(b).length;
    const bad = await runCli(['skills', 'pin', 'add', 'not-a-skill', '--catalog', 'openclaw-main', '--json'], { env: b.env });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout + bad.stderr).toContain('skill_resolver_pin_unknown');
    const long = await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main', '--line', 'x'.repeat(101)], { env: b.env });
    expect(long.exitCode).toBe(2);
    const ok = await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main', '--line', 'Before any production deploy', '--json'], { env: b.env });
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ rendered: ['deploy-service'], openclaw_agents_updated: ['main'] });
    expect(calls(b).length).toBe(before);
    const st = readState(b).agents.main;
    expect(st.pinned_ids).toEqual(['deploy-service']);
    expect(st.pinned_block).toContain('id: "deploy-service" when: "Before any production deploy"');
    expect(st.pinned_block).toContain('skills_read({name})');
    const off = await setup(b, ['--skill-loading', 'off']);
    expectExit(off, 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(pluginDir(b))).toBe(false);
    expect(calls(b).at(-1)).toBe('plugins uninstall gbrain-skill-resolver --force');
    const list = await runCli(['skills', 'pin', 'list', '--catalog', 'openclaw-main', '--json'], { env: b.env });
    expect(JSON.parse(list.stdout).pins).toEqual([{ name: 'deploy-service', line: 'Before any production deploy' }]);
  });
});

test('catalog names: distinct agent ids never share a catalog, and plain ids keep their plain name', () => {
  const long = 'a'.repeat(60);
  const names = ['main', 'work', 'Work', 'a-b', 'a.b', long + 'x', long + 'y'].map(openclawCatalogName);
  expect(names[0]).toBe('openclaw-main');
  expect(names[1]).toBe('openclaw-work');
  expect(new Set(names).size).toBe(names.length);
  for (const n of names) expect(n).toMatch(/^openclaw-[a-z0-9][a-z0-9_-]{0,53}$/);
});

describe.skipIf(!NODE)('the gbrain-skill-resolver plugin under Node', () => {
  test('a retried attempt of the same run resolves nothing new: its own text gets the first block back, other text (OpenClaw\'s continuation) gets none', async () => {
    const b = box({ skills: 250 });
    await setup(b, ['--skill-loading', 'resolve']);
    const cont = 'Continue the current task from the existing transcript, preserving completed work and the user constraints.';
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox', run: 'r1' }],
      ['turn', { text: cont, run: 'r1' }],
      ['turn', { text: 'filler task number 7 with nothing to match', run: 'r2', session: 'agent:main:s2' }],
      ['turn', { text: 'triage the email inbox', run: 'r2', session: 'agent:main:s2' }],
      ['turn', { text: 'triage the email inbox', run: 'r3', session: 'agent:main:s3' }],
    ], undefined, { DRIVE_LOG_LINES: '5' });
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[1]?.appendContext ?? '').toBe('');
    expect(out[3]?.appendContext ?? '').toBe('');
    expect(out[4].appendContext).toContain('email-triage');
    expect(logLines(b).map((l) => l.outcome)).toEqual(['suggested', 'retry', out[2]?.appendContext ? 'suggested' : 'no_match', 'retry', 'suggested']);
  });

  test('a retried attempt whose transcript already carries the first attempt\'s block gets no second copy', async () => {
    const b = box({ skills: 250 });
    await setup(b, ['--skill-loading', 'resolve']);
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox', run: 'r1', carry: true }],
      ['turn', { text: 'triage the email inbox', run: 'r1', carry: true }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[1]?.appendContext ?? '').toBe('');
    expect(logLines(b).map((l) => l.outcome)).toEqual(['suggested', 'retry']);
  });

  test('live: pins every owner turn, up to 3 suggestions, pinned never suggested, retry commits once; skips internal turns; shadow and off inject nothing', async () => {
    const b = box({ skills: 250 });
    await setup(b, ['--skill-loading', 'resolve']);
    await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main'], { env: b.env });
    const out = drive(b, [
      ['turn', { text: 'deploy the service to production and triage the email inbox', run: 'r1', ctx: OWNER }],
      ['turn', { text: 'deploy the service to production and triage the email inbox', run: 'r1', ctx: OWNER }],
      ['turn', { text: 'sync the calendar', provenance: 'inter_session' }],
      ['turn', { text: 'filler task number 249', session: 'agent:main:s9' }],
      ['read', { name: 'email-triage' }],
      ['state', { mode: 'shadow' }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:s2' }],
      ['state', { mode: 'off' }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:s3' }],
    ], '--max-old-space-size=256', { DRIVE_LOG_LINES: '6' });
    expect(out[0].appendSystemContext).toContain('<pinned_skills>');
    expect(out[0].appendContext).toContain('<relevant_skills>');
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[0].appendContext).not.toContain('"deploy-service"');
    expect((out[0].appendContext.match(/^- id:/gm) ?? []).length).toBeLessThanOrEqual(3);
    expect(out[1]).toEqual(out[0]);
    expect(out[2]).toBeNull();
    expect(out[3].appendContext).toContain('zz-filler-249');
    expect(out[3].appendSystemContext).toBeUndefined();
    expect(out[6]).toBeNull();
    expect(out[8]).toBeNull();
    const lines = logLines(b);
    expect(lines.map((l) => l.outcome)).toEqual(['suggested', 'retry', 'skipped_provenance', 'suggested', 'read', 'would_suggest']);
    expect(lines.find((l) => l.outcome === 'read')).toMatchObject({ skill: 'email-triage', suggested: true, pinned: false });
    expect(JSON.stringify(lines)).not.toContain('production');
    const sessions = readdirSync(join(gbrainHome(b), 'skill-index', 'sessions'));
    expect(sessions.length).toBeGreaterThan(0);
  });

  test('real OpenClaw event shape: the first turn is ranked, each later turn on its own message, in live and shadow', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const out = drive(b, [
      ['turn', { text: 'deploy the service to production' }],
      ['turn', { text: 'triage the email inbox' }],
      ['asserts', {}],
      ['state', { mode: 'shadow' }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:s2' }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:s2' }],
    ], undefined, { DRIVE_LOG_LINES: '4' });
    expect(out[0].appendContext).toContain('"deploy-service"');
    expect(out[1].appendContext).toContain('"email-triage"');
    expect(out[1].appendContext).not.toContain('"deploy-service"');
    expect(out[2]).toBe(2);
    expect(out[4]).toBeNull();
    expect(out[5]).toBeNull();
    expect(logLines(b).map((l) => [l.outcome, l.suggested])).toEqual([
      ['suggested', ['deploy-service']], ['suggested', ['email-triage']], ['would_suggest', ['calendar-sync']], ['would_suggest', ['email-triage']],
    ]);
  });

  test('a turn whose run is no longer active (ctx.hookInvocation.assertActive throws) commits nothing to the session', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const sessions = () => { try { return readdirSync(join(gbrainHome(b), 'skill-index', 'sessions')).length; } catch { return 0; } };
    drive(b, [['turn', { text: 'triage the email inbox', inactive: true }]], undefined, { DRIVE_LOG_LINES: '1' });
    expect(sessions()).toBe(0);
    drive(b, [['turn', { text: 'triage the email inbox' }]], undefined, { DRIVE_LOG_LINES: '2' });
    expect(sessions()).toBe(1);
  });

  test('the daily log keeps event order when a skill read follows a turn at once', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const steps: unknown[] = [];
    const want: string[] = [];
    for (let i = 0; i < 4; i++) {
      steps.push(['turn', { text: 'triage the email inbox', session: 'agent:main:o' + i }]);
      want.push('suggested');
      for (let j = 0; j < 40; j++) { steps.push(['read', { name: 'skill-' + i + '-' + j }]); want.push('skill-' + i + '-' + j); }
    }
    drive(b, steps, undefined, { DRIVE_LOG_LINES: String(want.length) });
    expect(logLines(b).filter((l) => l.agent === 'main').map((l) => l.skill ?? l.outcome)).toEqual(want);
  });

  test('the description floor holds: body-only matches are never suggested', async () => {
    const b = box();
    const skills = join(b.state, 'workspace', 'skills');
    mkdirSync(join(skills, 'zeta-notes'), { recursive: true });
    writeFileSync(join(skills, 'zeta-notes', 'SKILL.md'), '---\nname: zeta-notes\ndescription: Use when you keep a journal\n---\nAlso covers quarterly xylophone tuning.\n');
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const out = drive(b, [
      ['turn', { text: 'xylophone tuning' }],
      ['turn', { text: 'triage the email inbox and the xylophone tuning', session: 'agent:main:s2' }],
    ]);
    expect(out[0]).toBeNull();
    expect(out[1].appendContext).toContain('email-triage');
    expect(out[1].appendContext).not.toContain('zeta-notes');
    const lines = logLines(b).filter((l) => l.agent === 'main');
    expect(lines[0]).toMatchObject({ outcome: 'no_match', suggested: [] });
    expect(lines[1].strengths.every((s: string) => ['named', 'name', 'triggers', 'routing', 'description'].includes(s))).toBe(true);
  });

  test('rollout knobs: control arm, owner senders, first-turn pins and compaction', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve', '--pins-route', 'first_turn', '--owner-sender', 'owner-1']);
    await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main'], { env: b.env });
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox', sender: 'owner-1', ctx: OWNER }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1', ctx: OWNER }],
      ['turn', { text: 'sync the calendar', sender: 'stranger', session: 'agent:main:s5' }],
      ['compact', {}],
      ['turn', { text: 'sync the calendar please', sender: 'owner-1', ctx: OWNER }],
      ['state', { live_fraction: 0 }],
      ['turn', { text: 'triage the email inbox', sender: 'owner-1', session: 'agent:main:s6', ctx: OWNER }],
    ]);
    expect(out[0].appendSystemContext).toBeUndefined();
    expect(out[0].appendContext).toContain('<pinned_skills>');
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[1].appendContext).not.toContain('<pinned_skills>');
    expect(out[2]).toBeNull();
    expect(out[4].appendContext).toContain('<pinned_skills>');
    expect(out[6]?.appendContext ?? '').not.toContain('<relevant_skills>');
    const lines = logLines(b);
    expect(lines.find((l) => l.outcome === 'skipped_sender')).toBeTruthy();
    expect(lines.at(-1)).toMatchObject({ arm: 'control', outcome: 'would_suggest' });
  });

  test('fails closed: a turn with no sender under an owner allowlist, and a remembered block once the arm is no longer live', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve', '--owner-sender', 'owner-1']);
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox' }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1' }],
      ['state', { mode: 'shadow' }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1' }],
      ['state', { mode: 'live', live_fraction: 0 }],
      ['turn', { text: 'sync the calendar', sender: 'owner-1' }],
    ]);
    expect(out[0]?.appendContext ?? '').not.toContain('<relevant_skills>');
    expect(out[1].appendContext).toContain('calendar-sync');
    expect(out[3]?.appendContext ?? '').not.toContain('<relevant_skills>');
    expect(out[5]?.appendContext ?? '').not.toContain('<relevant_skills>');
    expect(logLines(b)[0]).toMatchObject({ outcome: 'skipped_sender' });
  });

  test('the version-skew refresh never inherits GBRAIN_SKILL_LOADING, so a gateway env cannot turn the plugin off', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const rec = join(b.root, 'gbrain-calls.log');
    writeFileSync(b.bin, '#!/bin/sh\necho "skill_loading=[$GBRAIN_SKILL_LOADING] $*" >> \'' + rec + '\'\n[ "$1" = "--version" ] && echo "gbrain 99.0.0"\nexit 0\n');
    drive(b, [['turn', { text: 'triage the email inbox' }], ['sleep', { ms: 1500 }]], undefined, { GBRAIN_SKILL_LOADING: 'spring' });
    const lines = readFileSync(rec, 'utf8').trim().split('\n');
    expect(lines).toContain('skill_loading=[] setup openclaw --skills-index-only');
  });

  test('refuses a library writable by others, and survives a process-only NODE_OPTIONS flag', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const sha = readState(b).library_sha256;
    chmodSync(join(gbrainHome(b), 'lib', sha + '.mjs'), 0o666);
    const out = drive(b, [['turn', { text: 'triage the email inbox' }]], '--max-old-space-size=256 --title=gateway');
    expect(out[0]).toBeNull();
    expect(logLines(b).map((l) => l.code)).toContain('skill_resolver_library_mismatch');
  });

  test('a stuck worker: every turn returns within the deadline, misses are logged, the worker is restarted', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const slow = 'export const GBRAIN_VERSION = "test"; export async function resolveSkills() { const end = Date.now() + 400; while (Date.now() < end) {} return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; } export async function commitSessionAsync() {} export async function buildSkillIndex() {}\n';
    const sha = createHash('sha256').update(slow).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), slow, { mode: 0o644 });
    const st = readState(b);
    st.library_sha256 = sha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const t0 = Date.now();
    drive(b, [1, 2, 3].map((i) => ['turn', { text: 'triage the email inbox ' + i }]), undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '' });
    const outcomes = logLines(b).map((l) => l.code ?? l.outcome);
    expect(outcomes.filter((c) => c === 'skill_resolve_timeout').length).toBe(3);
    expect(outcomes).toContain('skill_resolver_worker_stuck');
    expect(logLines(b).filter((l) => l.outcome === 'timeout').every((l) => l.ms < 200)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(30_000);
  });

  test('a catalog over 200 skills gets the 100 ms warm deadline: a 65 ms resolve is suggested and committed there, times out on a smaller catalog, and a wedged worker still times out and commits nothing', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const commits = join(b.root, 'commits');
    mkdirSync(commits);
    const receipt = join(gbrainHome(b), 'skill-index', readState(b).agents.main.catalog, 'receipt.json');
    const useLibrary = (waitMs: number, growOnRebuild = false) => {
      const lib = 'import { writeFileSync } from "node:fs";\nexport const GBRAIN_VERSION = "test";\nlet n = 0;\n'
        + 'export async function resolveSkills(input, opts) { await new Promise((r) => setTimeout(r, ' + waitMs + ')); const name = "deadline-" + opts.deadlineMs; '
        + 'return { output: { block: "<skills>" + name + "</skills>", suggestions: [{ name, path: null, match_strength: "name" }], deduped: [], meta: {} }, pending: { key: name + "-" + n++, delta: {} } }; }\n'
        + 'export async function commitSessionAsync(home, key) { writeFileSync(' + JSON.stringify(commits + '/') + ' + key, ""); }\n'
        + (growOnRebuild ? 'import { readFileSync } from "node:fs";\nexport async function buildSkillIndex() { const r = JSON.parse(readFileSync(' + JSON.stringify(receipt) + ', "utf8")); r.catalog.skill_count = ' + (LARGE_CATALOG_SKILLS + 1) + '; writeFileSync(' + JSON.stringify(receipt) + ', JSON.stringify(r)); }\n' : 'export async function buildSkillIndex() {}\n');
      const sha = createHash('sha256').update(lib).digest('hex');
      writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), lib, { mode: 0o644 });
      const st = readState(b);
      st.library_sha256 = sha;
      writeFileSync(statePath(b), JSON.stringify(st));
    };
    const setSkills = (n: number) => { const r = JSON.parse(readFileSync(receipt, 'utf8')); r.catalog.skill_count = n; writeFileSync(receipt, JSON.stringify(r)); };
    const turn = (text: string) => {
      const before = existsSync(join(gbrainHome(b), 'skill-index', 'logs')) ? logLines(b).length : 0;
      drive(b, [['turn', { text }]], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '', DRIVE_LOG_LINES: String(before + 1) });
      return logLines(b).slice(before).find((l) => l.session_class !== undefined);
    };
    expect(JSON.parse(readFileSync(receipt, 'utf8')).catalog.skill_count).toBeLessThanOrEqual(LARGE_CATALOG_SKILLS);
    useLibrary(0);
    expect(turn('triage the email inbox')).toMatchObject({ outcome: 'suggested', suggested: ['deadline-' + (WARM_DEADLINE_MS - 5)] });
    useLibrary(65);
    expect(turn('triage the email inbox')).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout', deadline_ms: WARM_DEADLINE_MS });
    setSkills(LARGE_CATALOG_SKILLS + 1);
    expect(turn('triage the email inbox')).toMatchObject({ outcome: 'suggested', suggested: ['deadline-' + (LARGE_CATALOG_DEADLINE_MS - 5)] });
    useLibrary(400);
    const wedged = turn('triage the email inbox');
    expect(wedged).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout', deadline_ms: LARGE_CATALOG_DEADLINE_MS });
    expect(wedged.ms).toBeLessThan(LARGE_CATALOG_DEADLINE_MS + 200); // gstack-timing-ok: the turn ending at its deadline is the contract under test
    expect(readdirSync(commits).sort()).toEqual(['deadline-' + (WARM_DEADLINE_MS - 5) + '-0', 'deadline-' + (LARGE_CATALOG_DEADLINE_MS - 5) + '-0'].sort());
    setSkills(3);
    useLibrary(65, true);
    const before = logLines(b).length;
    drive(b, [['turn', { text: 'triage the email inbox' }], ['changed', {}], ['sleep', { ms: 150 }], ['turn', { text: 'triage the email inbox again' }]], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '', DRIVE_LOG_LINES: String(before + 3) });
    expect(logLines(b).slice(before).filter((l) => l.session_class !== undefined).map((l) => l.deadline_ms ?? l.suggested[0])).toEqual([WARM_DEADLINE_MS, 'deadline-' + (LARGE_CATALOG_DEADLINE_MS - 5)]);
  });
});

describe.skipIf(!NODE)('doctor skill_resolver: the OpenClaw plugin', () => {
  test('re-checks OpenClaw\'s skill list: a skill it no longer lists or now hides warns, its fix stops suggesting it without installing anything, and no OpenClaw config changes', async () => {
    const b = box();
    const list = (skills: object[]) => { const f = join(b.root, 'skills-list-' + Math.random().toString(36).slice(2) + '.json'); writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills })); return { SKILLS_LIST_JSON: f }; };
    const all = ['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, modelVisible: true }));
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', 'owner-1'], list(all)), 0);
    expect(readState(b).agents.main.exclude_ids).toEqual([]);
    const config = readFileSync(join(b.state, 'openclaw.json'), 'utf8');
    const before = readFileSync(b.calls, 'utf8');
    const doctor = async (env: Record<string, string>) => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, ...env } })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect((await doctor(list(all))).status).toBe('ok');
    const cut = await doctor(list(all.filter((s) => s.name !== 'email-triage')));
    expect(cut).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_host_load_cut' } });
    expect(cut.message).toContain('skills.limits.maxCandidatesPerRoot');
    expect(cut.message).toContain('skills.limits.maxSkillsLoadedPerSource');
    expect(cut.message).toContain('email-triage');
    expect(cut.fix.argv).toEqual(['gbrain', 'setup', 'openclaw', '--skills-index-only']);
    const hidden = await doctor(list(all.map((s) => (s.name === 'calendar-sync' ? { ...s, modelVisible: false } : s))));
    expect(hidden).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_host_hidden' } });
    expect(hidden.message).toContain('calendar-sync');
    expect(hidden.fix.argv).toEqual(cut.fix.argv);
    const hiddenList = list(all.map((s) => (s.name === 'calendar-sync' ? { ...s, modelVisible: false } : s)));
    const turnRule = readFileSync(join(b.state, 'gbrain', 'gbrain-turn-rule', 'index.js'), 'utf8');
    const fixed = await runCli([...hidden.fix.argv.slice(1), '--gbrain-bin', b.bin], { env: { ...b.env, ...hiddenList } });
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    expect(readState(b).agents.main.exclude_ids).toEqual(['calendar-sync']);
    expect((await doctor(hiddenList)).status).toBe('ok');
    expect(readFileSync(join(b.state, 'gbrain', 'gbrain-turn-rule', 'index.js'), 'utf8')).toBe(turnRule);
    expect(readFileSync(join(b.state, 'openclaw.json'), 'utf8')).toBe(config);
    expect(readFileSync(b.calls, 'utf8').slice(before.length).split('\n').filter((l) => l && !l.startsWith('skills list') && !l.startsWith('gateway call skills.status'))).toEqual([]);
  });

  test('reports p50, p95 and p99 turn durations and names the deadline it judges misses against: 50 ms, 100 ms once the catalog holds more than 200 skills', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'shadow']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const file = join(dir, 'openclaw-' + at.slice(0, 10) + '.jsonl');
    const write = (ms: number, outcome: string, extra = {}) => writeFileSync(file, JSON.stringify({ at, outcome, ms, ...extra }) + '\n', { flag: 'a' });
    for (let ms = 1; ms <= 100; ms++) write(ms, 'would_suggest');
    write(900, 'skipped_provenance');
    write(900, 'retry');
    const doctor = async () => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    const ok = await doctor();
    expect(ok.status).toBe('ok');
    expect(ok.details.openclaw.recent.latency).toEqual({ p50_ms: 50, p95_ms: 95, p99_ms: 99 });
    expect(ok.details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS);
    expect(ok.message).toContain('p50/p95/p99 50/95/99 ms');
    for (let i = 0; i < 10; i++) write(WARM_DEADLINE_MS, 'timeout', { code: 'skill_resolve_timeout', deadline_ms: WARM_DEADLINE_MS });
    const small = await doctor();
    expect(small).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout' } });
    expect(small.details.openclaw.recent.missed_deadlines_ms).toEqual([WARM_DEADLINE_MS]);
    expect(small.message).toContain('missed the 50 ms deadline');
    expect(small.message).toContain('p99');
    const receipt = join(gbrainHome(b), 'skill-index', readState(b).agents.main.catalog, 'receipt.json');
    const r = JSON.parse(readFileSync(receipt, 'utf8'));
    r.catalog.skill_count = LARGE_CATALOG_SKILLS + 1;
    writeFileSync(receipt, JSON.stringify(r));
    const rebuilt = await doctor();
    expect(rebuilt.details.openclaw.agents[0].deadline_ms).toBe(LARGE_CATALOG_DEADLINE_MS);
    // Pre-v16 running gateway (v15) still enforces the legacy 500-skill threshold, so a 201..500 catalog reports 50 ms until upgraded.
    const savedBeforeV15 = readFileSync(file, 'utf8');
    writeFileSync(file, savedBeforeV15 + JSON.stringify({ at: new Date(Date.now() + 1000).toISOString(), plugin: OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION - 1, agent: 'main', outcome: 'no_match', ms: 2 }) + '\n');
    const preUpgrade = await doctor();
    expect(preUpgrade.details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS);
    writeFileSync(file, savedBeforeV15);
    expect(rebuilt.message).toContain('missed the 50 ms deadline');
    for (let i = 0; i < 10; i++) write(LARGE_CATALOG_DEADLINE_MS, 'error', { code: 'skill_resolve_timeout', deadline_ms: LARGE_CATALOG_DEADLINE_MS });
    const large = await doctor();
    expect(large).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout' } });
    expect(large.details.openclaw.recent.deadline_misses).toBe(20);
    expect(large.message).toContain('missed the 50 ms or 100 ms deadline');
  });

  test('misses logged by plugin code that recorded no deadline are judged against each agent\'s current deadline', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'shadow']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const file = join(dir, 'openclaw-' + at.slice(0, 10) + '.jsonl');
    for (let i = 0; i < 20; i++) writeFileSync(file, JSON.stringify({ at, outcome: 'would_suggest', ms: 10 }) + '\n', { flag: 'a' });
    for (let i = 0; i < 5; i++) writeFileSync(file, JSON.stringify({ at, outcome: 'timeout', code: 'skill_resolve_timeout', ms: 60 }) + '\n', { flag: 'a' });
    const receipt = join(gbrainHome(b), 'skill-index', readState(b).agents.main.catalog, 'receipt.json');
    const r = JSON.parse(readFileSync(receipt, 'utf8'));
    r.catalog.skill_count = LARGE_CATALOG_SKILLS + 1;
    writeFileSync(receipt, JSON.stringify(r));
    const d = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(d).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout', openclaw: { recent: { missed_deadlines_ms: [] } } } });
    expect(d.message).toContain('missed the 100 ms deadline');
  });

  test('an install from before the large-catalog deadline (plugin code 8) reads as outdated, and setup writes the current code', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(OPENCLAW_SKILL_PLUGIN_CODE_VERSION).toBeGreaterThan(8); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=8 the installed code from before the large-catalog deadline
    const index = join(pluginDir(b), 'index.js');
    const current = 'const PLUGIN_VERSION = "' + OPENCLAW_SKILL_PLUGIN_CODE_VERSION + '";';
    expect(readFileSync(index, 'utf8')).toContain(current);
    writeFileSync(index, readFileSync(index, 'utf8').replace(current, 'const PLUGIN_VERSION = "8";'));
    const doctor = async () => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    const old = await doctor();
    expect(old).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_plugin_outdated', openclaw: { loader_version: 8 } } });
    expect(old.message).toContain(`catalogs over ${LARGE_CATALOG_SKILLS} skills`);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readFileSync(index, 'utf8')).toContain(current);
    expect((await doctor()).details.code).not.toBe('skill_resolver_plugin_outdated');
  });

  test('reports the deadline-miss rate from the daily logs and warns above 5% once there are 20 turns', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'shadow']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const file = join(dir, 'openclaw-' + at.slice(0, 10) + '.jsonl');
    const write = (n: number, outcome: string, extra = {}) => { for (let i = 0; i < n; i++) writeFileSync(file, JSON.stringify({ at, outcome, ...extra }) + '\n', { flag: 'a' }); };
    const old = new Date(Date.now() - 30 * 3600 * 1000).toISOString();
    writeFileSync(file, JSON.stringify({ at: old, outcome: 'timeout', code: 'skill_resolve_timeout' }) + '\n');
    write(20, 'would_suggest');
    write(3, 'skipped_provenance');
    write(1, 'timeout', { code: 'skill_resolve_timeout' });
    const doctor = async () => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    const ok = await doctor();
    expect(ok.status).toBe('ok');
    expect(ok.details.openclaw.recent).toMatchObject({ turns: 24, deadline_misses: 1, miss_rate: 1 / 21 });
    expect(ok.message).toContain('deadline misses 4.8%');
    write(1, 'timeout', { code: 'skill_resolve_timeout' });
    const warn = await doctor();
    expect(warn).toMatchObject({ status: 'warn', details: { code: 'skill_resolve_timeout' } });
    expect(warn.details.openclaw.recent.miss_rate).toBeCloseTo(2 / 22);
  });
});


describe.skipIf(!NODE)('owner senders in shared group sessions (plugin code 10)', () => {
  const OWNER_ID = 'owner-sender-7731';
  const STRANGER_ID = 'stranger-4410';
  const GROUP = 'agent:main:chatapp:group:-100';
  const at = (id: string) => ({ messageProvider: 'chatapp', channelContext: { sender: { id }, chat: { id: '-100', type: 'group' } } });
  const dm = { messageProvider: 'chatapp', channelContext: { sender: { id: OWNER_ID }, chat: { id: OWNER_ID, type: 'private' } } };
  const ownerSkills = (b: Box) => {
    const dir = join(b.state, 'workspace', 'skills');
    for (const [name, description] of [['private-ledger', 'Use when you review the private household ledger'], ['contacts-book', 'Use when you look up a phone number in the contacts book']]) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + description + '\naudience: owner\n---\nSteps.\n');
    }
  };
  const pin = async (b: Box, name: string, ...extra: string[]) => expect((await runCli(['skills', 'pin', 'add', name, '--catalog', 'openclaw-main', ...extra], { env: b.env })).exitCode).toBe(0);
  const turns = (b: Box) => logLines(b).filter((l) => l.session_class !== undefined);
  const logText = (b: Box) => { const dir = join(gbrainHome(b), 'skill-index', 'logs'); return readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join(''); };
  const doctor = async (b: Box) => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');

  test('every turn line says owner_sender as a boolean, true only for a verified owner sender, on owner, group, skipped, silent, no-match and timeout turns, and no line names a sender', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    const text = 'review the private household ledger';
    drive(b, [
      ['turn', { text, sender: OWNER_ID, session: 'agent:main:main', ctx: dm }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }],
      ['turn', { text, sender: STRANGER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, session: GROUP, ctx: { channelContext: { chat: { id: '-100', type: 'group' } } } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), senderIsOwner: false } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), trigger: 'cron' } }],
      ['turn', { text: 'zzqx plorb vintle', sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, provenance: 'inter_session', ctx: at(OWNER_ID) }],
    ], undefined, { DRIVE_LOG_LINES: '9' });
    const lines = turns(b);
    expect(lines.map((l) => [l.session_class, l.owner_sender, l.outcome])).toEqual([
      ['owner', true, 'suggested'], ['group', true, 'suggested'], ['group', false, 'skipped_sender'], ['group', false, 'skipped_sender'],
      ['group', false, expect.any(String)], ['group', false, expect.any(String)], ['cron', false, 'skipped_provenance'], ['group', true, 'no_match'], ['relay', false, 'skipped_provenance'],
    ]);
    expect(lines.every((l) => typeof l.owner_sender === 'boolean')).toBe(true);
    const slow = 'export const GBRAIN_VERSION = "test"; export async function resolveSkills() { const end = Date.now() + 400; while (Date.now() < end) {} return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; } export async function commitSessionAsync() {} export async function buildSkillIndex() {}\n';
    const sha = createHash('sha256').update(slow).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), slow, { mode: 0o644 });
    const st = readState(b);
    st.library_sha256 = sha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const late = drive(b, [
      ['turn', { text, sender: OWNER_ID, session: 'agent:main:main', ctx: dm }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
    ], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '', DRIVE_LOG_LINES: '13' });
    expect(turns(b).slice(9).map((l) => [l.session_class, l.owner_sender, l.outcome, !!l.withdrawn])).toEqual([['owner', true, 'timeout', false], ['group', true, 'timeout', false], ['group', false, 'timeout', true]]);
    expect(late[1]).toBeNull();
    expect(late[2]).toEqual({ appendSystemContext: WITHDRAWN });
    const raw = logText(b);
    expect(raw).not.toContain(OWNER_ID);
    expect(raw).not.toContain(STRANGER_ID);
  });

  test('a verified owner sender\'s group turn gets owner-only skills (by front matter and by --owner-skill) but never the owner\'s rule, pins or session-start brief', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID, '--owner-skill', 'calendar-sync', '--operator-rule', 'Owner rule.', '--conversation-operator-rule', 'Group rule.']), 0);
    await pin(b, 'deploy-service');
    await pin(b, 'email-triage', '--brief');
    const text = 'sync the calendar and review the private household ledger';
    const hostGroup = 'agent:main:chatapp:group:-200';
    const out = drive(b, [
      ['turn', { text, sender: OWNER_ID, session: 'agent:main:main', ctx: { ...dm, sessionId: 'dm-sess' } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), sessionId: 'grp-sess' } }],
      ['turn', { text, sender: OWNER_ID, session: hostGroup, ctx: { ...CONVERSATION(hostGroup), ...at(OWNER_ID), sessionId: 'grp-sess-2' } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(STRANGER_ID), sessionId: 'grp-sess' } }],
    ], undefined, { DRIVE_LOG_LINES: '4' });
    expect(out[0].appendSystemContext).toContain('Owner rule.');
    expect(out[0].appendSystemContext).toContain('"deploy-service"');
    expect(out[0].appendContext).toContain('<session_brief>');
    for (const i of [1, 2]) {
      expect(out[i].appendSystemContext, 'turn ' + i).toBe('<operator_rule>\nGroup rule.\n</operator_rule>');
      expect(out[i].appendContext, 'turn ' + i).toContain('private-ledger');
      expect(out[i].appendContext, 'turn ' + i).toContain('calendar-sync');
      for (const leak of ['Owner rule.', 'deploy-service', 'session_brief', 'email-triage', 'owner_context_withdrawn']) expect(JSON.stringify(out[i]), 'turn ' + i).not.toContain(leak);
    }
    expect(out[3].appendSystemContext.startsWith(WITHDRAWN + '\n\n<operator_rule>\nGroup rule.')).toBe(true);
    for (const leak of ['private-ledger', 'calendar-sync', 'deploy-service', 'Owner rule.', 'session_brief']) expect(JSON.stringify(out[3])).not.toContain(leak);
    expect(turns(b).map((l) => [l.session_class, l.audience, l.owner_sender, !!l.brief, !!l.withdrawn])).toEqual([
      ['owner', 'sender', true, true, false], ['group', 'unknown', true, false, false], ['group', 'host', true, false, false], ['group', 'unknown', false, false, true],
    ]);
    expect(readFileSync(join(gbrainHome(b), 'openclaw-session-briefs.jsonl'), 'utf8').trim().split('\n').length).toBe(1);
  });

  test('fail closed: a stranger, a contradicted or missing sender, senderIsOwner false, a non-user turn, a channel and an install with no owner sender never get owner-only skills in a group', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    const text = 'review the private household ledger';
    const channel = 'agent:main:chatapp:channel:c-1';
    const hostGroup = 'agent:main:chatapp:group:-300';
    const out = drive(b, [
      ['turn', { text, sender: STRANGER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(STRANGER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), senderIsOwner: false } }],
      ['turn', { text, session: GROUP, ctx: { channelContext: { chat: { id: '-100', type: 'group' } } } }],
      ['turn', { text, sender: OWNER_ID, session: hostGroup, ctx: { ...CONVERSATION(hostGroup), ...at(OWNER_ID), senderIsOwner: false } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, ctx: { ...at(OWNER_ID), trigger: '' } }],
      ['turn', { text, sender: OWNER_ID, session: GROUP, provenance: 'inter_session', ctx: at(OWNER_ID) }],
      ['turn', { text, sender: OWNER_ID, session: channel, ctx: { messageProvider: 'chatapp', channelContext: { sender: { id: OWNER_ID }, chat: { id: 'c-1', type: 'channel' } } } }],
    ], undefined, { DRIVE_LOG_LINES: '8' });
    for (let i = 0; i < out.length; i++) expect(JSON.stringify(out[i] ?? {}), 'turn ' + i).not.toContain('private-ledger');
    for (const i of [0, 1, 2, 3, 4, 5]) expect(out[i].appendSystemContext.startsWith(WITHDRAWN), 'turn ' + i).toBe(true);
    expect(out[6]).toBeNull();
    expect(JSON.stringify(out[7] ?? {})).not.toContain('owner_context_withdrawn');
    expect(turns(b).map((l) => [l.session_class, l.owner_sender])).toEqual([
      ['group', false], ['group', false], ['group', false], ['group', false], ['group', false], ['group', false], ['relay', false], ['channel', true],
    ]);
    const open = box();
    ownerSkills(open);
    expectExit(await setup(open, ['--skill-loading', 'resolve', '--require-owner-sender']), 0);
    const none = drive(open, [['turn', { text, sender: OWNER_ID, session: GROUP, ctx: at(OWNER_ID) }]], undefined, { DRIVE_LOG_LINES: '1' });
    expect(JSON.stringify(none[0] ?? {})).not.toContain('private-ledger');
    expect(JSON.stringify(none[0] ?? {})).not.toContain('owner_context_withdrawn');
    expect(turns(open)[0]).toMatchObject({ session_class: 'group', owner_sender: false });
  });

  test('alternating speakers in one group session: the owner\'s suggestions are withdrawn on every other turn, a retry never hands them on, the others\' dedupe is untouched by the owner\'s, and the owner gets owner-only skills again', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    await pin(b, 'calendar-sync', '--class', 'conversation');
    const both = 'review the private household ledger and triage the email inbox';
    const g = (id: string) => ({ ...at(id), sessionId: 'grp-sess' });
    const out = drive(b, [
      ['turn', { text: both, run: 'r1', sender: OWNER_ID, session: GROUP, ctx: g(OWNER_ID), carry: true }],
      ['sleep', { ms: 400 }],
      ['turn', { text: both, run: 'r1', sender: OWNER_ID, session: GROUP, ctx: g(STRANGER_ID) }],
      ['turn', { text: both, run: 'r2', sender: STRANGER_ID, session: GROUP, ctx: g(STRANGER_ID) }],
      ['turn', { text: 'zzqx plorb vintle', run: 'r3', sender: OWNER_ID, session: GROUP, ctx: g(STRANGER_ID) }],
      ['turn', { text: 'look up a phone number in the contacts book', run: 'r4', sender: OWNER_ID, session: GROUP, ctx: g(OWNER_ID) }],
    ], undefined, { DRIVE_LOG_LINES: '5' });
    const [owner1, , spoofed, stranger, quiet, owner2] = out;
    expect(owner1.appendContext).toContain('private-ledger');
    expect(owner1.appendContext).toContain('email-triage');
    expect(owner1.appendSystemContext).not.toContain('owner_context_withdrawn');
    expect(spoofed.appendSystemContext.startsWith(WITHDRAWN + '\n\n<pinned_skills>')).toBe(true);
    expect(spoofed.appendContext).toContain('email-triage');
    expect(spoofed.appendContext).not.toContain('private-ledger');
    expect(stranger).toEqual({ appendSystemContext: spoofed.appendSystemContext });
    expect(quiet).toEqual({ appendSystemContext: spoofed.appendSystemContext });
    expect(owner2.appendSystemContext).toBe(spoofed.appendSystemContext.slice(WITHDRAWN.length + 2));
    expect(owner2.appendContext).toContain('contacts-book');
    expect(turns(b).map((l) => [l.owner_sender, l.outcome, !!l.withdrawn])).toEqual([
      [true, 'suggested', false], [false, 'suggested', true], [false, 'skipped_sender', true], [false, 'no_match', true], [true, 'suggested', false],
    ]);
    expect(turns(b)[1].suggested).not.toContain('private-ledger');
    const d = await doctor(b);
    expect(d.details.openclaw.recent).toMatchObject({ group_owner_turns: 2, owner_skills_outside_owner: 0, by_owner_sender: { owner: 2, other: 3, unrecorded: 0 } });
    expect(d.message).toContain('2 group turns from a verified owner sender');
    expect(d.details.code).not.toBe('skill_resolver_owner_skill_outside_owner');
  });

  test('plugin code 10: a version 9 install reads as outdated until setup rewrites it, and doctor reads lines without owner_sender as unrecorded and warns on owner-only suggestions outside the owner\'s turns', async () => {
    expect(OPENCLAW_SKILL_PLUGIN_CODE_VERSION).toBeGreaterThan(9); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=9 the installed code from before owner_sender turn lines
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', OWNER_ID]), 0);
    const index = join(pluginDir(b), 'index.js');
    const current = 'const PLUGIN_VERSION = "' + OPENCLAW_SKILL_PLUGIN_CODE_VERSION + '";';
    expect(readFileSync(index, 'utf8')).toContain(current);
    writeFileSync(index, readFileSync(index, 'utf8').replace(current, 'const PLUGIN_VERSION = "9";'));
    const old = await doctor(b);
    expect(old).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_plugin_outdated', openclaw: { loader_version: 9 } } });
    expect(old.message).toContain('owner_sender');
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readFileSync(index, 'utf8')).toContain(current);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    const file = join(dir, 'openclaw-' + now.slice(0, 10) + '.jsonl');
    const row = (plugin: string, extra: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ at: now, plugin, agent: 'main', audience: 'unknown', ...extra }) + '\n', { flag: 'a' });
    row('9', { outcome: 'suggested', session_class: 'group', suggested: ['email-triage'] });
    expect((await doctor(b)).details.code).toBe('skill_resolver_plugin_outdated');
    const v = String(OPENCLAW_SKILL_PLUGIN_CODE_VERSION);
    row(v, { outcome: 'suggested', session_class: 'group', owner_sender: true, suggested: ['private-ledger'] });
    row(v, { outcome: 'suggested', session_class: 'owner', owner_sender: false, suggested: ['contacts-book'] });
    row(v, { outcome: 'would_suggest', session_class: 'direct', owner_sender: false, suggested: ['email-triage'] });
    row(v, { outcome: 'suggested', session_class: 'channel', owner_sender: true, suggested: ['private-ledger'] });
    row(v, { outcome: 'suggested', session_class: 'group', owner_sender: false, suggested: ['contacts-book', 'email-triage'] });
    const d = await doctor(b);
    expect(d).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_owner_skill_outside_owner' }, fix: { actor: 'user' } });
    expect(d.fix.docs).toEndWith('docs/guides/skill-resolver.md#skill_resolver_owner_skill_outside_owner');
    expect(d.details.openclaw.recent).toMatchObject({ by_owner_sender: { owner: 2, other: 3, unrecorded: 1 }, group_owner_turns: 1, owner_skills_outside_owner: 2, owner_skills_outside_owner_ids: ['private-ledger', 'contacts-book'] });
    expect(d.message).toContain('2 owner-only suggestions outside the owner\'s turns');
  });

  test('plugin code 10: an agent anyone can reach through its main session still reports skill_resolver_owner_unverified when owner-only suggestions also went outside the owner\'s turns', async () => {
    const b = box();
    ownerSkills(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(dir, 'openclaw-' + now.slice(0, 10) + '.jsonl'), JSON.stringify({ at: now, plugin: String(OPENCLAW_SKILL_PLUGIN_CODE_VERSION), agent: 'main', audience: 'unknown', outcome: 'suggested', session_class: 'channel', owner_sender: false, suggested: ['private-ledger'] }) + '\n'); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=10 the 10 is the date slice, not the plugin version
    const d = await doctor(b);
    expect(d.details.code).toBe('skill_resolver_owner_unverified');
    expect(d.details.openclaw.recent.owner_skills_outside_owner).toBe(1);
  });
});

describe.skipIf(!NODE)('GST-4377: gbrain setup openclaw --send-guard', () => {
  test('saves the mode and allow list per agent with the pinned list, records the opt-in, and shows them in --status --json and doctor; bad values refuse', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask', '--send-guard-allow', 'send_email']), 0);
    expect(readState(b).agents.main).toMatchObject({ send_guard: 'ask', send_guard_allow: ['send_email'], send_guard_list: { version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST } });
    const optin = join(gbrainHome(b), 'openclaw-send-guard.json');
    expect(Object.keys(JSON.parse(readFileSync(optin, 'utf8')).agents)).toEqual(['main']);
    expect((statSync(optin).mode & 0o777).toString(8)).toBe('600');
    const status = async () => { const r = await runCli(['setup', 'openclaw', '--status', '--json'], { env: b.env }); expectExit(r, 0); return JSON.parse(r.stdout); };
    const first = await status();
    expect(first.plugin).toMatchObject({ installed_code_version: OPENCLAW_SKILL_PLUGIN_CODE_VERSION, running_code_version: null, send_guard_min_code_version: 13 }); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=13 send_guard_min_code_version stays at SEND_GUARD_PLUGIN_VERSION (13)
    expect(first.send_guard_list).toMatchObject({ version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST });
    expect(first.agents).toEqual([expect.objectContaining({ id: 'main', send_guard: 'ask', effective: 'ask', send_guard_allow: ['send_email'], plugin_code_version: OPENCLAW_SKILL_PLUGIN_CODE_VERSION, enforced: false, summary: 'reminder only' })]);
    const human = await runCli(['setup', 'openclaw', '--status'], { env: b.env });
    expect(human.stdout).toContain('agent main: reminder only; send guard ask; scheduled runs may use send_email');

    const od = await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'owner-direct', '--json'], { env: b.env, timeoutMs: 110_000 });
    expectExit(od, 0);
    expect(od.stdout).toContain('no --owner-sender is set, so every listed call asks');
    expect(readState(b).agents.main).toMatchObject({ send_guard: 'owner-direct', send_guard_allow: ['send_email'] });
    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'off', '--send-guard-allow', 'none', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    expect(readState(b).agents.main).toMatchObject({ send_guard: 'off', send_guard_allow: [] });
    expect(Object.keys(JSON.parse(readFileSync(optin, 'utf8')).agents)).toEqual(['main']);

    for (const [argv, said] of [
      [['setup', 'openclaw', '--skills-index-only', '--send-guard', 'strict'], "unknown --send-guard 'strict'"],
      [['setup', 'openclaw', '--skills-index-only', '--send-guard-allow', 'label_email'], 'label_email is not'],
      [['setup', 'claude-code', '--instructions-only', '--send-guard', 'ask'], 'are for openclaw only'],
      [['setup', 'openclaw', '--skill-loading', 'off', '--send-guard', 'ask'], 'cannot be set while turning the OpenClaw skill resolver off'],
    ] as const) {
      const r = await runCli([...argv], { env: b.env });
      expectExit(r, 2);
      expect(r.stderr).toContain(said);
    }

    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'ask', '--send-guard-allow', 'message', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    const index = join(pluginDir(b), 'index.js');
    writeFileSync(index, readFileSync(index, 'utf8').replace(/const PLUGIN_VERSION = "\d+";/, 'const PLUGIN_VERSION = "12";'));
    const refresh = await runCli(['setup', 'openclaw', '--skills-index-only', '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(refresh.stdout).toContain('skill_resolver_send_guard_outdated');
    const doctor = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(doctor).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_send_guard_outdated' } });
    expect(doctor.message).toContain('--send-guard ask is set (--send-guard-allow message)');
    expect(doctor.message).toContain('send guard ask (scheduled runs may use message)');
    expect(doctor.fix.actor).toBe('user');
    expect(doctor.fix.argv).toBeUndefined();
    expect(doctor.fix.user_message).toContain('run gbrain setup openclaw --skill-loading resolve --agent main (keep the --workspace and --name flags');
    expect(doctor.fix.user_message).toContain('restart the OpenClaw gateway');
    expect((await status()).agents[0]).toMatchObject({ plugin_code_version: 12, enforced: false, summary: 'reminder only' });

    const before = readFileSync(statePath(b), 'utf8');
    const off = await setup(b, ['--skill-loading', 'off']);
    expectExit(off, 3);
    expect(off.stdout + off.stderr).toContain('skill_resolver_send_guard_set');
    expect(off.stdout + off.stderr).toContain('gbrain setup openclaw --skill-loading off --send-guard off');
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);
    expect(existsSync(optin)).toBe(true);
    expect(existsSync(index)).toBe(true);
    for (const extra of [['--dry-run'], ['--skill-loading', 'spring']]) {
      const r = await setup(b, extra[0] === '--dry-run' ? ['--skill-loading', 'off', '--dry-run'] : extra);
      expectExit(r, 3);
      expect(r.stdout + r.stderr).toContain('skill_resolver_send_guard_set');
    }
    const unset = readState(b);
    delete unset.agents.main.send_guard;
    writeFileSync(statePath(b), JSON.stringify(unset));
    expectExit(await setup(b, ['--skill-loading', 'off']), 3);
    expect(existsSync(index)).toBe(true);
    rmSync(statePath(b));
    expectExit(await setup(b, ['--skill-loading', 'off']), 3);
    expect(existsSync(optin)).toBe(true);
    expect(existsSync(index)).toBe(true);
    writeFileSync(statePath(b), before);
    const mixed = await runCli(['setup', 'openclaw', '--status', '--skills-index-only', '--send-guard', 'off'], { env: b.env });
    expectExit(mixed, 2);
    expect(mixed.stderr).toContain('--status only reads the send guard state');
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);
    const envOff = { ...b.env, GBRAIN_SKILL_LOADING: 'off' };
    expectExit(await runCli(['setup', 'openclaw', '--status', '--json'], { env: envOff }), 0);
    const envDrop = await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'off'], { env: envOff, timeoutMs: 110_000 });
    expectExit(envDrop, 2);
    expect(envDrop.stderr).toContain('cannot be set while turning the OpenClaw skill resolver off');
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);

    rmSync(statePath(b));
    expect((await status()).agents).toEqual([expect.objectContaining({ id: 'main', send_guard: null, effective: 'ask', effective_reason: 'send_guard_state_missing' })]);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask']), 0);
    expectExit(await setup(b, ['--remove']), 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(optin)).toBe(false);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask']), 0);
    expectExit(await setup(b, ['--skill-loading', 'off', '--send-guard', 'off']), 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(optin)).toBe(false);
    expect(existsSync(index)).toBe(false);
  });
});

describe.skipIf(!NODE)('GST-4608: rebuild_cause + debounce, opt-in cron/relay resolver & #10809 setup follow-ups', () => {
  test('GST-4608: every rebuild logs structured rebuild_cause (skill_changed_hook, missing_index, file_mtime_changed), bursts debounce cleanly, and doctor aggregates causes', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    // Burst of 5 rapid skill_changed triggers inside the debounce window coalesces into one rebuild.
    const envBurst = {
      OPENCLAW_STATE_DIR: b.state, OPENCLAW_CALLS: b.calls, GBRAIN_HOME: b.home,
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_DEBOUNCE_MS: '250',
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_MS: '1',
    };
    drive(b, [
      ['changed', {}], ['sleep', { ms: 20 }],
      ['changed', {}], ['sleep', { ms: 20 }],
      ['changed', {}], ['sleep', { ms: 20 }],
      ['changed', {}], ['sleep', { ms: 20 }],
      ['changed', {}], ['logs', { lines: 2 }], ['sleep', { ms: 350 }],
    ], undefined, { ...envBurst, DRIVE_LOG_LINES: '2' });
    const burstLines = logLines(b);
    const burstRebuilts = burstLines.filter((l) => l.outcome === 'rebuilt');
    expect(burstRebuilts).toHaveLength(1);
    expect(burstRebuilts[0]).toMatchObject({ outcome: 'rebuilt', catalog: 'openclaw-main', rebuild_cause: 'skill_changed_hook', coalesced: 4, code: null });
    const burstRefreshed = burstLines.filter((l) => l.outcome === 'refreshed');
    expect(burstRefreshed[0]).toMatchObject({ outcome: 'refreshed', rebuild_cause: 'skill_changed_hook', code: null });

    // Missing index triggers immediate rebuild with rebuild_cause: 'missing_index' even inside a 60s normal cooldown.
    const catDir = join(gbrainHome(b), 'skill-index', 'openclaw-main');
    const beforeMissing = logLines(b).length;
    drive(b, [
      ['changed', {}],
      ['logs', { lines: beforeMissing + 2 }],
      ['rm', { files: [join(catDir, 'index.bin'), join(catDir, 'receipt.json')] }],
      ['turn', { text: 'triage the email inbox' }],
      ['logs', { lines: beforeMissing + 4 }],
    ], undefined, {
      OPENCLAW_STATE_DIR: b.state, OPENCLAW_CALLS: b.calls, GBRAIN_HOME: b.home,
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_MS: '60000',
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_DEBOUNCE_MS: '50',
      DRIVE_LOG_LINES: String(beforeMissing + 4),
    });
    const afterMissing = logLines(b).slice(beforeMissing);
    const missingRebuilt = afterMissing.find((l) => l.outcome === 'rebuilt' && l.rebuild_cause === 'missing_index');
    expect(missingRebuilt).toMatchObject({ outcome: 'rebuilt', catalog: 'openclaw-main', rebuild_cause: 'missing_index', code: null });

    // Modifying a SKILL.md so resolve sees stale index triggers rebuild with rebuild_cause: 'file_mtime_changed'.
    const skillMd = join(b.state, 'workspace', 'skills', 'email-triage', 'SKILL.md');
    writeFileSync(skillMd, '---\nname: email-triage\ndescription: Use when you triage the email inbox and archive mail\n---\nUpdated steps.\n');
    const future = new Date(Date.now() + 5_000);
    utimesSync(skillMd, future, future);
    rmSync(join(catDir, 'stat-check'), { force: true });
    const beforeStale = logLines(b).length;
    drive(b, [['turn', { text: 'triage the email inbox' }]], undefined, {
      OPENCLAW_STATE_DIR: b.state, OPENCLAW_CALLS: b.calls, GBRAIN_HOME: b.home,
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_MS: '1',
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_DEBOUNCE_MS: '50',
      DRIVE_LOG_LINES: String(beforeStale + 2),
    });
    const afterStale = logLines(b).slice(beforeStale);
    const staleRebuilt = afterStale.find((l) => l.outcome === 'rebuilt');
    expect(staleRebuilt).toMatchObject({ outcome: 'rebuilt', catalog: 'openclaw-main', rebuild_cause: 'file_mtime_changed', code: null });

    const doc = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(doc.details.openclaw.recent.rebuilds).toBe(4);
    expect(doc.details.openclaw.recent.rebuilds_by_cause).toEqual({
      skill_changed_hook: 2,
      missing_index: 1,
      file_mtime_changed: 1,
    });
  });

  test('GST-4608: opt-in fail-closed read-only resolver for agentTurn cron and relay turns keeps owner-audience isolation airtight', async () => {
    const b = box();
    mkdirSync(join(b.state, 'workspace', 'skills', 'private-ledger'), { recursive: true });
    writeFileSync(join(b.state, 'workspace', 'skills', 'private-ledger', 'SKILL.md'), '---\nname: private-ledger\ndescription: Use when you review the private household ledger\naudience: owner\n---\nSteps.\n');
    expectExit(await setup(b, [
      '--skill-loading', 'resolve',
      '--owner-sender', 'owner-1',
      '--owner-skill', 'calendar-sync',
      '--operator-rule', 'Owner rule line.',
      '--conversation-operator-rule', 'Conversation rule line.',
    ]), 0);
    expect((await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main'], { env: b.env })).exitCode).toBe(0);
    expect((await runCli(['skills', 'pin', 'add', 'email-triage', '--catalog', 'openclaw-main', '--brief'], { env: b.env })).exitCode).toBe(0);

    // Default OFF: agentTurn cron and relay turns stay silent.
    const defaultOut = drive(b, [
      ['turn', { text: 'triage the email inbox', session: 'agent:main:cron:nightly:run:1', provenance: 'internal_system', ctx: { trigger: 'cron' } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:relay-ops', provenance: 'inter_session' }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    expect(defaultOut).toEqual([null, null]);
    expect(logLines(b).map((l) => [l.session_class, l.outcome, l.owner_sender])).toEqual([
      ['cron', 'skipped_provenance', false],
      ['relay', 'skipped_provenance', false],
    ]);

    // Invalid non-person classes still refused.
    for (const bad of ['heartbeat', 'webhook', 'internal', 'owner,heartbeat']) {
      expectExit(await setup(b, ['--skill-loading', 'resolve', '--suggest-in', bad]), 2);
    }

    // Opt in to cron and relay.
    expectExit(await setup(b, ['--skills-index-only', '--agent', 'main', '--suggest-in', 'owner,conversation,cron,relay']), 0);
    expect(readState(b).agents.main.suggest_classes).toEqual(['owner', 'conversation', 'cron', 'relay']);

    const sessionsDir = join(gbrainHome(b), 'skill-index', 'sessions');
    const briefLedger = join(gbrainHome(b), 'openclaw-session-briefs.jsonl');
    const beforeLogs = logLines(b).length;
    const out = drive(b, [
      // 1. Isolated agentTurn cron -> read-only non-owner suggestions in appendContext only.
      ['turn', { text: 'triage the email inbox', session: 'agent:main:cron:nightly:run:1', provenance: 'internal_system', ctx: { trigger: 'cron' } }],
      // 2. Isolated agentTurn cron asking for owner-audience and --owner-skill -> NEVER suggested.
      ['turn', { text: 'review the private household ledger and sync the calendar', session: 'agent:main:cron:nightly:run:2', provenance: 'internal_system', ctx: { trigger: 'cron' } }],
      // 3. Inter-session relay (even with owner sender id passed) -> read-only non-owner suggestions, owner_sender=false.
      ['turn', { text: 'triage the email inbox', sender: 'owner-1', session: 'agent:main:relay-ops', provenance: 'inter_session' }],
      // 4. Relay session key without host provenance asking for owner skill -> owner_sender=false, NEVER sees owner skill.
      ['turn', { text: 'review the private household ledger and sync the calendar', sender: 'owner-1', session: 'agent:main:relay-alice-example', ctx: { inputProvenance: null } }],
      // 5. Main-session cron (NOT isolated agentTurn) -> fails closed.
      ['turn', { text: 'triage the email inbox', session: 'agent:main:main', provenance: 'internal_system', ctx: { trigger: 'cron' } }],
      // 6. Cron session key with user trigger -> fails closed.
      ['turn', { text: 'triage the email inbox', session: 'agent:main:cron:nightly:run:3', ctx: { trigger: 'user' } }],
      // 7. Subagent with inter_session provenance -> fails closed.
      ['turn', { text: 'triage the email inbox', session: 'agent:main:subagent:1', provenance: 'inter_session' }],
      // 8. Heartbeat and webhook -> always silent.
      ['turn', { text: 'triage the email inbox', session: 'agent:main:main', ctx: { trigger: 'heartbeat' } }],
      ['turn', { text: 'triage the email inbox', session: 'hook:ext-1', ctx: { trigger: 'event' } }],
      // 9. Channel whose peer id starts with 'relay-' and non-owner sender -> classed 'channel' (not 'relay'), obeys --owner-sender.
      ['turn', { text: 'triage the email inbox', sender: 'stranger-9', session: 'agent:main:chat:channel:relay-ops', provenance: 'external_user' }],
      // 10. Relay key with explicit external_user provenance -> fails closed (never automated relay).
      ['turn', { text: 'triage the email inbox', sender: 'owner-1', session: 'agent:main:relay-alice-example', provenance: 'external_user' }],
      // 11. Relay key paired with contradictory owner-private memoryAudience -> stays read-only relay, NEVER promoted to owner.
      ['turn', { text: 'triage the email inbox and review the private household ledger', session: 'agent:main:relay-worker', ctx: { memoryAudience: { kind: 'owner-private', agentId: 'main' }, inputProvenance: null } }],
      // 12. Conversation whose peer segment is named 'cron' with cron trigger -> fails closed (not isolated agentTurn cron).
      ['turn', { text: 'triage the email inbox', session: 'agent:main:chat:group:cron', provenance: 'internal_system', ctx: { trigger: 'cron' } }],
      // 13. Incomplete cron key missing job id -> fails closed.
      ['turn', { text: 'triage the email inbox', session: 'agent:main:cron', provenance: 'internal_system', ctx: { trigger: 'cron' } }],
    ], undefined, { DRIVE_LOG_LINES: String(beforeLogs + 14) });

    // Eligible cron & relay turns got appendContext suggestions and NO appendSystemContext/pins/rules/brief/withdrawal.
    expect(out[0]?.appendContext).toContain('email-triage');
    expect(out[0]?.appendSystemContext).toBeUndefined();
    expect(out[0]?.appendContext).not.toContain('<session_brief>');
    expect(out[2]?.appendContext).toContain('email-triage');
    expect(out[2]?.appendSystemContext).toBeUndefined();

    // Owner-audience skills NEVER appear on cron or relay turns.
    for (const i of [0, 1, 2, 3]) {
      const body = JSON.stringify(out[i] ?? '');
      expect(body).not.toContain('private-ledger');
      expect(body).not.toContain('calendar-sync');
      expect(body).not.toContain('Owner rule line.');
      expect(body).not.toContain('Conversation rule line.');
      expect(body).not.toContain('owner_context_withdrawn');
    }

    // Fail-closed turns got nothing (turn 9 is a non-owner channel turn: gets conversation rule/pins only, no suggestions).
    expect(out.slice(4, 9)).toEqual([null, null, null, null, null]);
    expect(out[9]?.appendContext).toBeUndefined();
    expect(out[10]).toBeNull();
    // Turn 11 (relay key + contradictory owner-private memoryAudience) stays strictly read-only relay: gets public skill only, NO owner pins/rule/brief/skills.
    expect(out[11]?.appendContext).toContain('email-triage');
    expect(out[11]?.appendSystemContext).toBeUndefined();
    expect(JSON.stringify(out[11] ?? '')).not.toContain('private-ledger');
    expect(JSON.stringify(out[11] ?? '')).not.toContain('Owner rule line.');
    expect(out[12]).toBeNull();
    expect(out[13]).toBeNull();

    // Strictly read-only on disk: no session dedupe file and no brief ledger written.
    expect(existsSync(sessionsDir) ? readdirSync(sessionsDir) : []).toEqual([]);
    expect(existsSync(briefLedger)).toBe(false);

    const rows = logLines(b).slice(beforeLogs);
    expect(rows.map((l) => [l.session_class, l.outcome, l.owner_sender, !!l.read_only])).toEqual([
      ['cron', 'suggested', false, true],
      ['cron', 'no_match', false, true],
      ['relay', 'suggested', false, true],
      ['relay', 'no_match', false, true],
      ['cron', 'skipped_provenance', false, false],
      ['cron', 'skipped_class', false, false],
      ['relay', 'skipped_provenance', false, false],
      ['heartbeat', 'skipped_provenance', false, false],
      ['webhook', 'skipped_provenance', false, false],
      ['channel', 'skipped_sender', false, false],
      ['relay', 'skipped_class', false, false],
      ['relay', 'suggested', false, true],
      ['cron', 'skipped_provenance', false, false],
      ['cron', 'skipped_provenance', false, false],
    ]);

    // Shadow mode on opted-in cron/relay logs would_suggest with read_only:true and injects nothing.
    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--skill-loading', 'shadow', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    const beforeShadowLogs = logLines(b).length;
    const shadowOut = drive(b, [
      ['turn', { text: 'triage the email inbox', session: 'agent:main:cron:daily:run:1', provenance: 'internal_system', ctx: { trigger: 'cron' } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:relay-worker', provenance: 'inter_session' }],
    ], undefined, { DRIVE_LOG_LINES: String(beforeShadowLogs + 2) });
    expect(shadowOut).toEqual([null, null]);
    expect(existsSync(sessionsDir) ? readdirSync(sessionsDir) : []).toEqual([]);
    const shadowRows = logLines(b).slice(beforeShadowLogs);
    expect(shadowRows.map((l) => [l.session_class, l.outcome, l.owner_sender, !!l.read_only])).toEqual([
      ['cron', 'would_suggest', false, true],
      ['relay', 'would_suggest', false, true],
    ]);

    // Doctor verifies 0 owner-only suggestions outside owner turns.
    const doc = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(doc.details.openclaw.recent.owner_skills_outside_owner).toBe(0);
  });

  test('GST-4608: #10809 setup follow-ups (--send-guard-allow mode pairing, --remove under GBRAIN_SKILL_LOADING=off, pre-mutation off refusal)', async () => {
    const b = box();
    // --send-guard-allow without an active --send-guard mode refuses before writing anything.
    const noMode = await setup(b, ['--skill-loading', 'resolve', '--send-guard-allow', 'send_email']);
    expectExit(noMode, 2);
    expect(noMode.stderr).toContain('--send-guard-allow');
    expect(existsSync(statePath(b))).toBe(false);

    // Install with active guard, then verify --send-guard-allow fails when guard is off and succeeds when active.
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask']), 0);
    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard-allow', 'send_email', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    expect(readState(b).agents.main.send_guard_allow).toEqual(['send_email']);
    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'off', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    // Turning the guard off clears saved send_guard_allow so re-arming later never resurrects a hidden allow list.
    expect(readState(b).agents.main.send_guard_allow).toEqual([]);
    const allowWhileOff = await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard-allow', 'send_email'], { env: b.env, timeoutMs: 110_000 });
    expectExit(allowWhileOff, 2);
    expect(allowWhileOff.stderr).toContain('--send-guard-allow');

    // Re-enable guard and verify --skill-loading off refuses BEFORE mutating AGENTS.md, skills index, or turn hook (setup.ts:1308).
    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--agent', 'main', '--send-guard', 'ask', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
    const agentsMd = join(b.state, 'workspace', 'AGENTS.md');
    const sentinel = '\n<!-- sentinel-untouched -->\n';
    writeFileSync(agentsMd, readFileSync(agentsMd, 'utf8') + sentinel);
    const agentsBefore = readFileSync(agentsMd, 'utf8');
    const callsBefore = existsSync(b.calls) ? readFileSync(b.calls, 'utf8') : '';
    const turnPluginPath = join(b.state, 'gbrain', 'gbrain-turn-rule', 'index.js');
    const turnBefore = existsSync(turnPluginPath) ? readFileSync(turnPluginPath, 'utf8') : null;

    for (const args of [
      ['--skill-loading', 'off', '--no-instructions'],
      ['--skill-loading', 'spring'],
    ]) {
      const r = await setup(b, args);
      expectExit(r, 3);
      expect(r.stdout + r.stderr).toContain('skill_resolver_send_guard_set');
      expect(readFileSync(agentsMd, 'utf8')).toBe(agentsBefore);
      expect(existsSync(b.calls) ? readFileSync(b.calls, 'utf8') : '').toBe(callsBefore);
      if (turnBefore !== null) expect(readFileSync(turnPluginPath, 'utf8')).toBe(turnBefore);
    }
    const idxOff = await runCli(['setup', 'openclaw', '--skills-index-only', '--skill-loading', 'off'], { env: b.env, timeoutMs: 110_000 });
    expectExit(idxOff, 3);
    expect(idxOff.stdout + idxOff.stderr).toContain('skill_resolver_send_guard_set');
    expect(readFileSync(agentsMd, 'utf8')).toBe(agentsBefore);

    // Explicit --remove under GBRAIN_SKILL_LOADING=off (and spring) removes the guarded plugin cleanly (setup.ts:1160).
    const optin = join(gbrainHome(b), 'openclaw-send-guard.json');
    for (const ambient of ['off', 'spring']) {
      expectExit(await setup(b, ['--skill-loading', 'resolve', '--send-guard', 'ask']), 0);
      expect(existsSync(statePath(b))).toBe(true);
      expect(existsSync(optin)).toBe(true);
      const removed = await setup(b, ['--remove'], { GBRAIN_SKILL_LOADING: ambient });
      expectExit(removed, 0);
      expect(existsSync(statePath(b))).toBe(false);
      expect(existsSync(optin)).toBe(false);
      expect(existsSync(pluginDir(b))).toBe(false);
    }
  });

  test('GST-4608: hardening (agent named hook keeps owner turns, missing agentId derives from sessionKey, queued rebuild revalidates current skill_dirs)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--suggest-in', 'owner,conversation,cron']), 0);
    // Add an agent literally named "hook" sharing the main catalog, plus confirm another agent "other" is NOT configured.
    const st = readState(b);
    st.agents.hook = { ...st.agents.main };
    writeFileSync(statePath(b), JSON.stringify(st, null, 2));

    const beforeLogs = existsSync(join(gbrainHome(b), 'skill-index', 'logs')) ? logLines(b).length : 0;
    const out = drive(b, [
      // 1. Agent named "hook" on its ordinary owner main session (with host owner-private audience) must resolve as owner, NOT webhook.
      ['turn', { text: 'triage the email inbox', session: 'agent:hook:main', ctx: { agentId: 'hook', trigger: 'user', memoryAudience: { kind: 'owner-private' } } }],
      // 2. When neither ctx.agentId nor event.agentId is supplied, a foreign sessionKey (agent:other:cron:job1) must NOT inherit main's --suggest-in cron.
      ['turn', { text: 'triage the email inbox', session: 'agent:other:cron:job1', provenance: 'internal_system', omitAgentId: true, ctx: { trigger: 'cron' } }],
    ], undefined, { DRIVE_LOG_LINES: String(beforeLogs + 1) });
    expect(out[0]?.appendContext).toContain('email-triage');
    expect(out[1]).toBeNull();
    const rows = logLines(b).slice(beforeLogs);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ session_class: 'owner', outcome: 'suggested' });

    // 3. Queued rebuild revalidates skill_dirs from state.json before publishing, so retired dirs never overwrite a moved workspace.
    const newSkillsDir = join(b.state, 'workspace', 'moved-skills');
    mkdirSync(join(newSkillsDir, 'moved-only-skill'), { recursive: true });
    writeFileSync(join(newSkillsDir, 'moved-only-skill', 'SKILL.md'), ['---', 'name: moved-only-skill', 'description: Handle quantum widget diagnostics exclusively in the moved workspace.', '---', '# Moved Only', ''].join('\n'));
    // Remove the temporary hook alias so openclaw-main has one authoritative agent entry.
    const stMainOnly = readState(b);
    delete stMainOnly.agents.hook;
    writeFileSync(statePath(b), JSON.stringify(stMainOnly, null, 2));
    const beforeMoveLogs = logLines(b).length;
    drive(b, [
      // First hook builds immediately (sets lastBuild); second hook queues for cooldown; then state moves skill_dirs before cooldown expires.
      ['changed', {}],
      ['logs', { lines: beforeMoveLogs + 2 }],
      ['changed', {}],
      ['state', { skill_dirs: [newSkillsDir] }],
      ['logs', { lines: beforeMoveLogs + 3 }],
    ], undefined, {
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_MS: '600',
      GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_DEBOUNCE_MS: '20',
      DRIVE_LOG_LINES: String(beforeMoveLogs + 3),
    });
    const afterMove = drive(b, [
      ['turn', { text: 'run quantum widget diagnostics', session: 'agent:main:s-moved', ctx: { trigger: 'user', memoryAudience: { kind: 'owner-private' } } }],
    ]);
    expect(afterMove[0]?.appendContext).toContain('moved-only-skill');
  });

  test('opt-in OpenClaw router: OFF by default (no API calls, fast lexical deadline); ON passes router: true with configured timeout, allowlisted env, and fail-open fallback', async () => {
    const b = box();
    let delayMs = 0;
    const seen: { path: string; auth: string | null; bearer: string | null; body: any }[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json();
        const path = new URL(req.url).pathname;
        seen.push({ path, auth: req.headers.get('x-api-key'), bearer: req.headers.get('authorization'), body });
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (path.endsWith('/chat/completions')) {
          return Response.json({
            choices: [{ message: { content: '{"needed": true, "skills": ["email-triage"]}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 400, completion_tokens: 10 },
          });
        }
        return Response.json({
          content: [{ type: 'text', text: '{"needed": true, "skills": ["calendar-sync"]}' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 500, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, // pregate-literal: LARGE_CATALOG_SKILLS=500 mock token usage fixture, unrelated to catalog threshold
        });
      },
    });
    const driveAsync = async (steps: unknown[], env: Record<string, string>) => {
      const script = join(b.root, 'drive-async.mjs');
      writeFileSync(script, String.raw`
import { pathToFileURL } from 'node:url';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, stepsJson, fixturePath] = process.argv.slice(2);
const real = JSON.parse(readFileSync(fixturePath, 'utf8'));
const m = (await import(pathToFileURL(dir + '/index.js').href)).default;
const h = {};
m.register({ on: (e, f) => { h[e] = f; } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(500); // pregate-literal: LARGE_CATALOG_SKILLS=500 worker startup wait in ms, unrelated to catalog threshold
const out = [];
const logLineCount = () => { try { return readdirSync(process.env.DRIVE_LOG_DIR).filter((f) => f.startsWith('openclaw-')).reduce((n, f) => n + readFileSync(join(process.env.DRIVE_LOG_DIR, f), 'utf8').split('\n').filter(Boolean).length, 0); } catch { return 0; } };
const waitForLogLines = async (n) => { const deadline = Date.now() + 30_000; while (logLineCount() < n && Date.now() < deadline) await sleep(20); };
for (const [, a] of JSON.parse(stepsJson)) {
  const sessionKey = a.session || 'agent:main:s1';
  const ctx = { ...real.first_turn.ctx, runId: a.run || 'drive-' + out.length, sessionKey, inputProvenance: { kind: 'external_user' }, hookInvocation: { assertActive: () => {} } };
  out.push(await h.before_prompt_build({ prompt: a.text, messages: [] }, ctx) ?? null);
}
await waitForLogLines(Number(process.env.DRIVE_LOG_LINES || 0));
await sleep(200);
console.log(JSON.stringify(out));
process.exit(0);
`);
      const proc = Bun.spawn([NODE!, script, pluginDir(b), JSON.stringify(steps), join(import.meta.dir, 'fixtures', 'openclaw-hook-events.json')], {
        env: { PATH: b.env.PATH!, HOME: b.home, DRIVE_LOG_DIR: join(gbrainHome(b), 'skill-index', 'logs'), ...env },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      const text = stdout.trim().split('\n').at(-1) ?? '';
      try { return JSON.parse(text); } catch { throw new Error('driveAsync failed: ' + stderr + text); }
    };
    try {
      const apiEnv = {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${srv.port}`,
        ANTHROPIC_API_KEY: 'k-test',
        UNRELATED_GATEWAY_FLAG: 'no',
      };

      // 1. Default OFF (and global skills.resolver.router: true for CLI/Claude Code/Codex alone must NEVER opt OpenClaw in).
      mkdirSync(gbrainHome(b), { recursive: true });
      writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({
        skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } },
      }));
      expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
      const docOff = await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, ...apiEnv } });
      expect(JSON.parse(docOff.stdout).checks[0].details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS);
      const offOut = await driveAsync([
        ['turn', { text: 'zzqx unmatched phrase', session: 'agent:main:s-off' }],
      ], { ...apiEnv, DRIVE_LOG_LINES: '1' });
      expect(offOut[0]?.appendContext).toBeUndefined();
      expect(seen).toHaveLength(0);
      expect(logLines(b).at(-1)?.router).toBeUndefined();

      // 2. Explicit OpenClaw opt-in via gbrain config set skills.resolver.per_harness.openclaw.router true (other harnesses refused); self-test makes 0 API calls.
      const badHarness = await runCli(['config', 'set', 'skills.resolver.per_harness.codex.router', 'true'], { env: b.env });
      expect(badHarness.exitCode).toBe(1);
      const setOc = await runCli(['config', 'set', 'skills.resolver.per_harness.openclaw.router', 'true'], { env: b.env });
      expect(setOc.exitCode, setOc.stderr).toBe(0);
      expectExit(await setup(b, ['--skills-index-only', '--agent', 'main'], apiEnv), 0);
      expect(seen).toHaveLength(0);
      const docOn = await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, ...apiEnv } });
      expect(JSON.parse(docOn.stdout).checks[0].details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS + 2000 + 100);

      // Turn with 150ms picker latency (past 50ms lexical deadline, well inside 2000ms router timeout) succeeds via picker.
      delayMs = 150;
      const beforeOnLogs = logLines(b).length;
      const onOut = await driveAsync([
        ['turn', { text: 'zzqx completely unrelated words', session: 'agent:main:s-on' }],
      ], { ...apiEnv, DRIVE_LOG_LINES: String(beforeOnLogs + 1) });
      expect(onOut[0]?.appendContext).toContain('calendar-sync');
      expect(seen).toHaveLength(1);
      expect(seen[0]!.auth).toBe('k-test');
      const onRow = logLines(b).slice(beforeOnLogs).find((r) => r.outcome === 'suggested');
      expect(onRow?.router).toMatchObject({ by: 'picker' });

      // 3. Configured router_timeout_ms (300ms) with slow picker (800ms) falls back cleanly to lexical suggestions (fail-open).
      writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({
        skills: { resolver: { router_model: 'anthropic:claude-haiku-5-5', router_timeout_ms: 300, per_harness: { openclaw: { router: true } } } },
      }));
      delayMs = 800;
      const beforeTimeoutLogs = logLines(b).length;
      const fallbackOut = await driveAsync([
        ['turn', { text: 'deploy a service to production', session: 'agent:main:s-timeout' }],
      ], { ...apiEnv, DRIVE_LOG_LINES: String(beforeTimeoutLogs + 1) });
      expect(fallbackOut[0]?.appendContext).toContain('deploy-service');
      const fbRow = logLines(b).slice(beforeTimeoutLogs).find((r) => r.outcome === 'suggested');
      expect(fbRow?.router).toMatchObject({ by: 'words', code: 'timeout' });

      // 4. Worker env isolation: loader allowlists only picker provider env vars plus configured router_api_key_env.
      const loaderText = readFileSync(join(pluginDir(b), 'index.js'), 'utf8');
      expect(loaderText).toContain('PICKER_ENV_KEYS');
      expect(loaderText).toContain('env: {}');
      writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({
        skills: {
          resolver: {
            router_model: 'compat:local-picker',
            router_base_url: `http://127.0.0.1:${srv.port}`,
            router_api_key_env: 'CUSTOM_PICKER_KEY',
            router_usd_per_mtok: [0.1, 0.5],
            per_harness: { openclaw: { router: true } },
          },
        },
      }));
      delayMs = 0;
      const beforeCompatLogs = logLines(b).length;
      const compatOut = await driveAsync([
        ['turn', { text: 'zzqx compat picker check', session: 'agent:main:s-compat' }],
      ], { ...apiEnv, CUSTOM_PICKER_KEY: 'k-compat', DRIVE_LOG_LINES: String(beforeCompatLogs + 1) });
      expect(compatOut[0]?.appendContext).toContain('email-triage');
      expect(seen.at(-1)?.bearer).toBe('Bearer k-compat');

      // 5. Outdated plugin loader (< 15) and pre-restart gateway still logging v14 both keep lexical deadline_ms in doctor.
      const loaderFile = join(pluginDir(b), 'index.js');
      const savedLoader = readFileSync(loaderFile, 'utf8');
      writeFileSync(loaderFile, savedLoader.replace('const PLUGIN_VERSION = "' + OPENCLAW_SKILL_PLUGIN_CODE_VERSION + '";', 'const PLUGIN_VERSION = "14";')); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=14 simulates pre-router plugin install
      const docOld = await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, ...apiEnv } });
      expect(JSON.parse(docOld.stdout).checks[0].details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS);
      writeFileSync(loaderFile, savedLoader);
      const logDir = join(gbrainHome(b), 'skill-index', 'logs');
      const todayFile = join(logDir, 'openclaw-' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const savedLog = readFileSync(todayFile, 'utf8');
      writeFileSync(todayFile, savedLog + JSON.stringify({ at: new Date().toISOString(), plugin: OPENCLAW_ROUTER_PLUGIN_VERSION - 1, agent: 'main', outcome: 'no_match', ms: 2 }) + '\n');
      const docPreRestart = await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, ...apiEnv } });
      expect(JSON.parse(docPreRestart.stdout).checks[0].details.openclaw.agents[0].deadline_ms).toBe(WARM_DEADLINE_MS);
      writeFileSync(todayFile, savedLog);

      // 6. Oversized (>1 MiB) config.json is rejected before reading on the gateway event loop, keeping turns lexical.
      writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({
        skills: { resolver: { router_model: 'anthropic:claude-haiku-5-5', per_harness: { openclaw: { router: true } } } },
        pad: 'x'.repeat(1_100_000),
      }));
      const callsBeforeBigCfg = seen.length;
      const bigCfgLogs = logLines(b).length;
      const bigCfgOut = await driveAsync([
        ['turn', { text: 'zzqx oversized config check', session: 'agent:main:s-bigcfg' }],
      ], { ...apiEnv, DRIVE_LOG_LINES: String(bigCfgLogs + 1) });
      expect(bigCfgOut[0]?.appendContext).toBeUndefined();
      expect(seen.length).toBe(callsBeforeBigCfg);
      expect(logLines(b).at(-1)?.router).toBeUndefined();

      // 7. Flipping per_harness.openclaw.router back to false disables picker immediately on the next turn (even if global router stays true).
      writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({
        skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5', per_harness: { openclaw: { router: false } } } },
      }));
      const callsBeforeDisable = seen.length;
      const disabledOut = await driveAsync([
        ['turn', { text: 'zzqx unmatched after disable', session: 'agent:main:s-disabled' }],
      ], { ...apiEnv, DRIVE_LOG_LINES: String(logLines(b).length + 1) });
      expect(disabledOut[0]?.appendContext).toBeUndefined();
      expect(seen.length).toBe(callsBeforeDisable);
    } finally {
      srv.stop(true);
    }
  });

  test('resolve turn logs include timing split (worker_wait_ms, rank_ms, cold) across spawn, warm turns, index reload, and timeouts without leaking turn text', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const receipt = join(gbrainHome(b), 'skill-index', readState(b).agents.main.catalog, 'receipt.json');
    const secretTurn = 'canary-turn-text-must-never-appear-in-logs';
    drive(b, [
      ['turn', { text: 'triage the email inbox ' + secretTurn, session: 'agent:main:s-split-1' }],
      ['turn', { text: 'sync my calendar events', session: 'agent:main:s-split-2' }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    const firstTwo = logLines(b).filter((l) => l.session_class !== undefined);
    expect(firstTwo).toHaveLength(2);
    expect(firstTwo[0]).toMatchObject({ cold: true });
    expect(firstTwo[1]).toMatchObject({ cold: false });
    for (const row of firstTwo) {
      expect(typeof row.worker_wait_ms).toBe('number');
      expect(Number.isFinite(row.worker_wait_ms) && row.worker_wait_ms >= 0).toBe(true);
      expect(typeof row.rank_ms).toBe('number');
      expect(Number.isFinite(row.rank_ms) && row.rank_ms >= 0).toBe(true);
      expect(JSON.stringify(row)).not.toContain(secretTurn);
    }

    // Rebuilding the catalog in-place (changing receipt.json + index.bin on disk) marks the next resolve cold, then warm again.
    const beforeReload = logLines(b).length;
    const script = join(b.root, 'drive-reload.mjs');
    writeFileSync(script, String.raw`
import { pathToFileURL } from 'node:url';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, receiptPath, fixturePath, logDir, targetLines] = process.argv.slice(2);
const real = JSON.parse(readFileSync(fixturePath, 'utf8'));
const m = (await import(pathToFileURL(dir + '/index.js').href)).default;
const h = {};
m.register({ on: (e, f) => { h[e] = f; } });
const turn = (text, s) => h.before_prompt_build({ prompt: text, messages: [] }, { ...real.first_turn.ctx, runId: 'r-' + s, sessionKey: 'agent:main:' + s, inputProvenance: { kind: 'external_user' }, hookInvocation: { assertActive() {} } });
await turn('triage the email inbox', 'rl-1');
await turn('sync my calendar events', 'rl-2');
// Mutate receipt.json size so catalog signature changes (simulating index reload).
const r = readFileSync(receiptPath, 'utf8');
writeFileSync(receiptPath, r + ' ');
await turn('deploy the service now', 'rl-3');
await turn('triage the email inbox again', 'rl-4');
const lineCount = () => { try { return readdirSync(logDir).filter((f) => f.startsWith('openclaw-')).reduce((n, f) => n + readFileSync(join(logDir, f), 'utf8').split('\n').filter(Boolean).length, 0); } catch { return 0; } };
const deadline = Date.now() + 10_000;
while (lineCount() < Number(targetLines) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 20));
process.exit(0);
`);
    const reloadRun = Bun.spawnSync([NODE!, script, pluginDir(b), receipt, join(import.meta.dir, 'fixtures', 'openclaw-hook-events.json'), join(gbrainHome(b), 'skill-index', 'logs'), String(beforeReload + 4)], {
      env: { PATH: b.env.PATH!, HOME: b.home, GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '2000' },
      stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
    });
    expect(reloadRun.exitCode, reloadRun.stderr.toString()).toBe(0);
    const reloadRows = logLines(b).slice(beforeReload).filter((l) => l.session_class !== undefined);
    expect(reloadRows.map((row) => row.cold)).toEqual([true, false, true, false]);

    // Timeout turns log worker_wait_ms, rank_ms: null, and cold without hanging.
    const slowLib = 'export const GBRAIN_VERSION = "test";\nexport async function resolveSkills() { await new Promise((r) => setTimeout(r, 400)); return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }\nexport async function commitSessionAsync() {}\nexport async function buildSkillIndex() {}\n';
    const sha = createHash('sha256').update(slowLib).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), slowLib, { mode: 0o644 });
    const st = readState(b);
    st.library_sha256 = sha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const beforeTimeout = logLines(b).length;
    drive(b, [['turn', { text: 'triage the email inbox', session: 'agent:main:s-to' }]], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '50', DRIVE_LOG_LINES: String(beforeTimeout + 1) });
    const toRow = logLines(b).slice(beforeTimeout).find((l) => l.outcome === 'timeout');
    expect(toRow).toMatchObject({ outcome: 'timeout', code: 'skill_resolve_timeout', rank_ms: null, cold: true });
    expect(typeof toRow.worker_wait_ms).toBe('number');
    expect(toRow.worker_wait_ms).toBeGreaterThanOrEqual(0);

    // Mid-resolve catalog mutation (rebuild completing while a turn awaits) must not mark the new generation warm; next turn still logs cold: true.
    const mutateLib = 'import { readFileSync, writeFileSync } from "node:fs";\nexport const GBRAIN_VERSION = "test";\nlet mutated = false;\n'
      + 'export function openCatalog() { return { async resolve(input) { if (!mutated && !input?.shadow) { mutated = true; const p = ' + JSON.stringify(receipt) + '; writeFileSync(p, readFileSync(p, "utf8") + " "); } return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }, close() {} }; }\n'
      + 'export async function resolveSkills() { return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }\n'
      + 'export async function commitSessionAsync() {}\nexport async function buildSkillIndex() {}\n';
    const mutSha = createHash('sha256').update(mutateLib).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', mutSha + '.mjs'), mutateLib, { mode: 0o644 });
    st.library_sha256 = mutSha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const beforeMut = logLines(b).length;
    drive(b, [
      ['turn', { text: 'triage email turn one', session: 'agent:main:s-mut-1' }],
      ['turn', { text: 'triage email turn two', session: 'agent:main:s-mut-2' }],
      ['turn', { text: 'triage email turn three', session: 'agent:main:s-mut-3' }],
    ], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '2000', DRIVE_LOG_LINES: String(beforeMut + 3) });
    const mutRows = logLines(b).slice(beforeMut).filter((l) => l.session_class !== undefined);
    expect(mutRows.map((row) => row.cold)).toEqual([true, true, false]);

    // Overlapping gen-A/gen-B turns: a slow gen-A turn finishing after a fast gen-B turn must not overwrite gen-B's signature.
    const overlapLib = 'import { readFileSync, writeFileSync } from "node:fs";\nexport const GBRAIN_VERSION = "test";\nlet realCalls = 0;\n'
      + 'export function openCatalog() { return { async resolve(input) { if (!input?.shadow) { realCalls++; if (realCalls === 1) { const p = ' + JSON.stringify(receipt) + '; writeFileSync(p, readFileSync(p, "utf8") + " "); await new Promise((r) => setTimeout(r, 150)); } } return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }, close() {} }; }\n'
      + 'export async function resolveSkills() { return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }\n'
      + 'export async function commitSessionAsync() {}\nexport async function buildSkillIndex() {}\n';
    const ovSha = createHash('sha256').update(overlapLib).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', ovSha + '.mjs'), overlapLib, { mode: 0o644 });
    st.library_sha256 = ovSha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const beforeOv = logLines(b).length;
    const ovScript = join(b.root, 'drive-overlap.mjs');
    writeFileSync(ovScript, String.raw`
import { pathToFileURL } from 'node:url';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, fixturePath, logDir, targetLines] = process.argv.slice(2);
const real = JSON.parse(readFileSync(fixturePath, 'utf8'));
const m = (await import(pathToFileURL(dir + '/index.js').href)).default;
const h = {};
m.register({ on: (e, f) => { h[e] = f; } });
await new Promise((r) => setTimeout(r, 300));
const turn = (text, s) => h.before_prompt_build({ prompt: text, messages: [] }, { ...real.first_turn.ctx, runId: 'ov-' + s, sessionKey: 'agent:main:' + s, inputProvenance: { kind: 'external_user' }, hookInvocation: { assertActive() {} } });
const pA = turn('first turn slow gen A', 'ov-a');
await new Promise((r) => setTimeout(r, 40));
await turn('second turn fast gen B', 'ov-b');
await pA;
await turn('third turn warm gen B', 'ov-c');
const lineCount = () => { try { return readdirSync(logDir).filter((f) => f.startsWith('openclaw-')).reduce((n, f) => n + readFileSync(join(logDir, f), 'utf8').split('\n').filter(Boolean).length, 0); } catch { return 0; } };
const deadline = Date.now() + 10_000;
while (lineCount() < Number(targetLines) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
process.exit(0);
`);
    const ovRun = Bun.spawnSync([NODE!, ovScript, pluginDir(b), join(import.meta.dir, 'fixtures', 'openclaw-hook-events.json'), join(gbrainHome(b), 'skill-index', 'logs'), String(beforeOv + 3)], {
      env: { PATH: b.env.PATH!, HOME: b.home, GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '2000' },
      stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
    });
    expect(ovRun.exitCode, ovRun.stderr.toString()).toBe(0);
    const ovRows = logLines(b).slice(beforeOv).filter((l) => l.session_class !== undefined);
    expect(ovRows).toHaveLength(3);
    expect(ovRows.at(-1)?.cold).toBe(false);

    // Live worker handle cache is LRU-bounded to 16 catalogs and closes evicted handles so agent churn cannot leak file descriptors.
    const lruMarker = join(b.root, 'lru-events.jsonl');
    const lruLib = 'import { appendFileSync } from "node:fs";\nexport const GBRAIN_VERSION = "test";\n'
      + 'export function openCatalog(catalogs) { const cat = catalogs[0]; appendFileSync(' + JSON.stringify(lruMarker) + ', JSON.stringify({ op: "open", cat }) + "\\n"); return { async resolve() { return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }, close() { appendFileSync(' + JSON.stringify(lruMarker) + ', JSON.stringify({ op: "close", cat }) + "\\n"); } }; }\n'
      + 'export async function resolveSkills() { return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }\n'
      + 'export async function commitSessionAsync() {}\nexport async function buildSkillIndex() {}\n';
    const lruSha = createHash('sha256').update(lruLib).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', lruSha + '.mjs'), lruLib, { mode: 0o644 });
    const lruState = readState(b);
    lruState.library_sha256 = lruSha;
    for (let i = 0; i < 18; i++) {
      lruState.agents['a' + i] = { ...lruState.agents.main, catalog: 'openclaw-a' + i };
    }
    writeFileSync(statePath(b), JSON.stringify(lruState));
    const beforeLru = logLines(b).length;
    const lruSteps: Array<[string, Record<string, unknown>]> = [];
    for (let i = 0; i < 18; i++) lruSteps.push(['turn', { text: 'check workflow ' + i, session: 'agent:a' + i + ':s1', ctx: { agentId: 'a' + i } }]);
    lruSteps.push(['turn', { text: 'recheck evicted catalog', session: 'agent:a0:s2', ctx: { agentId: 'a0' } }]);
    drive(b, lruSteps, undefined, { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '2000', DRIVE_LOG_LINES: String(beforeLru + 19) });
    const lruEvents = readFileSync(lruMarker, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { op: string; cat: string });
    const closedCats = lruEvents.filter((e) => e.op === 'close').map((e) => e.cat);
    expect(closedCats.length).toBeGreaterThanOrEqual(2);
    expect(closedCats).toContain('openclaw-a0');
    const lruRows = logLines(b).slice(beforeLru).filter((l) => l.session_class !== undefined);
    expect(lruRows.at(-1)?.cold).toBe(true);
  });

  test('register() triggers non-blocking background boot warm-up of worker and active catalogs, and survives warm-up errors cleanly', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const marker = join(b.root, 'warm-events.jsonl');
    const warmLib = 'import { appendFileSync } from "node:fs";\nexport const GBRAIN_VERSION = "test";\n'
      + 'export function openCatalog(catalogs) { return { async resolve(input, opts) { await new Promise((r) => setTimeout(r, 120)); appendFileSync(' + JSON.stringify(marker) + ', JSON.stringify({ catalogs, offline: !!opts?.offline, msg: input?.message }) + "\\n"); return { output: { block: "<skills>email-triage</skills>", suggestions: [{ name: "email-triage", path: null, match_strength: "name" }], deduped: [], meta: {} } }; }, close() {} }; }\n'
      + 'export async function resolveSkills() { return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }\n'
      + 'export async function commitSessionAsync() {}\nexport async function buildSkillIndex() {}\n';
    const sha = createHash('sha256').update(warmLib).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), warmLib, { mode: 0o644 });
    const st = readState(b);
    st.library_sha256 = sha;
    writeFileSync(statePath(b), JSON.stringify(st));

    // Full registration returns immediately (before the 120 ms warm completes), then completes warm in background before any turn.
    const probe = join(b.root, 'boot-warm.mjs');
    writeFileSync(probe, String.raw`
import { pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
const [dir, markerPath] = process.argv.slice(2);
const m = (await import(pathToFileURL(dir + '/index.js').href)).default;
m.register({ on() {} });
const doneSync = existsSync(markerPath);
const deadline = Date.now() + 10_000;
const readReady = () => {
  if (!existsSync(markerPath)) return null;
  const raw = readFileSync(markerPath, 'utf8');
  return raw.endsWith('\n') ? raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : null;
};
let events = null;
while ((events = readReady()) === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
console.log(JSON.stringify({ doneSync, events: events ?? [] }));
process.exit(0);
`);
    const r = Bun.spawnSync([NODE!, probe, pluginDir(b), marker], { env: { PATH: b.env.PATH!, HOME: b.home }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const out = JSON.parse(r.stdout.toString().trim().split('\n').at(-1)!);
    expect(out.doneSync).toBe(false);
    expect(out.events).toEqual([{ catalogs: ['openclaw-main'], offline: true, msg: 'ok' }]);

    // Bounded failure handling: if openCatalog throws during boot warm-up, register() does not throw and turns still run via fallback.
    const crashWarmLib = 'export const GBRAIN_VERSION = "test";\nlet calls = 0;\n'
      + 'export function openCatalog() { return { async resolve(_input, opts) { calls++; if (opts?.offline) throw new Error("boom during boot warm"); return { output: { block: "<skills>email-triage</skills>", suggestions: [{ name: "email-triage", path: null, match_strength: "name" }], deduped: [], meta: {} } }; }, close() {} }; }\n'
      + 'export async function resolveSkills() { return { output: { block: "<skills>email-triage</skills>", suggestions: [{ name: "email-triage", path: null, match_strength: "name" }], deduped: [], meta: {} } }; }\n'
      + 'export async function commitSessionAsync() {}\nexport async function buildSkillIndex() {}\n';
    const crashSha = createHash('sha256').update(crashWarmLib).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', crashSha + '.mjs'), crashWarmLib, { mode: 0o644 });
    st.library_sha256 = crashSha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const beforeFault = logLines(b).length;
    const faultOut = drive(b, [['turn', { text: 'triage the email inbox', session: 'agent:main:s-fault' }]], undefined, { DRIVE_LOG_LINES: String(beforeFault + 1) });
    expect(faultOut[0]?.appendContext).toContain('email-triage');
    expect(logLines(b).slice(beforeFault).some((l) => l.code === 'skill_resolver_worker_crash')).toBe(false);
  });

  test('metadata-only state reload keeps the warm worker (same threadId, zero respawn); worker-affecting library reload pre-warms asynchronously, swaps atomically without timeouts or zombie workers, and preserves fail-open and withdrawal (GST-5117)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', 'owner-1']), 0);
    const marker = join(b.root, 'reload-events.jsonl');
    const barrier = join(b.root, 'inflight-entered.flag');
    const makeLib = (tag: string, skillName: string, opts: { bootDelayMs?: number; warmDelayMs?: number; resolveDelayMs?: number; touchBarrierOnMsg?: string; waitForBarrierInWarm?: boolean } = {}) => {
      const bootDelay = opts.bootDelayMs ?? 0;
      const warmDelay = opts.warmDelayMs ?? 0;
      const resolveDelay = opts.resolveDelayMs ?? 0;
      const code = 'import { appendFileSync, existsSync, writeFileSync } from "node:fs";\n'
        + 'import { threadId } from "node:worker_threads";\n'
        + (bootDelay > 0 ? 'await new Promise((r) => setTimeout(r, ' + bootDelay + '));\n' : '')
        + 'export const GBRAIN_VERSION = ' + JSON.stringify('test-' + tag) + ';\n'
        + 'appendFileSync(' + JSON.stringify(marker) + ', JSON.stringify({ op: "boot", tag: ' + JSON.stringify(tag) + ', threadId }) + "\\n");\n'
        + 'export function openCatalog(catalogs) {\n'
        + '  return {\n'
        + '    async resolve(input, turnOpts) {\n'
        + '      if (turnOpts && turnOpts.offline) {\n'
        + (opts.waitForBarrierInWarm ? '        const end = Date.now() + 2000; while (!existsSync(' + JSON.stringify(barrier) + ') && Date.now() < end) await new Promise((r) => setTimeout(r, 5));\n' : '')
        + (warmDelay > 0 ? '        await new Promise((r) => setTimeout(r, ' + warmDelay + '));\n' : '')
        + '        appendFileSync(' + JSON.stringify(marker) + ', JSON.stringify({ op: "warm", tag: ' + JSON.stringify(tag) + ', threadId, catalogs }) + "\\n");\n'
        + '        return { output: { block: "", suggestions: [], deduped: [], meta: {} } };\n'
        + '      }\n'
        + (opts.touchBarrierOnMsg ? '      if (input && input.message === ' + JSON.stringify(opts.touchBarrierOnMsg) + ') writeFileSync(' + JSON.stringify(barrier) + ', "1");\n' : '')
        + (resolveDelay > 0 ? '      await new Promise((r) => setTimeout(r, ' + resolveDelay + '));\n' : '')
        + '      appendFileSync(' + JSON.stringify(marker) + ', JSON.stringify({ op: "resolve", tag: ' + JSON.stringify(tag) + ', threadId, msg: input && input.message }) + "\\n");\n'
        + '      return { output: { block: "<relevant_skills>" + ' + JSON.stringify(skillName) + ' + "</relevant_skills>", suggestions: [{ name: ' + JSON.stringify(skillName) + ', path: null, match_strength: "name" }], deduped: [], meta: {} }, pending: { key: "k-" + ' + JSON.stringify(tag) + ', delta: {} } };\n'
        + '    },\n'
        + '    close() { appendFileSync(' + JSON.stringify(marker) + ', JSON.stringify({ op: "close", tag: ' + JSON.stringify(tag) + ', threadId }) + "\\n"); },\n'
        + '  };\n'
        + '}\n'
        + 'export async function resolveSkills() { return { output: { block: "", suggestions: [], deduped: [], meta: {} } }; }\n'
        + 'export async function commitSessionAsync(_h, key) { appendFileSync(' + JSON.stringify(marker) + ', JSON.stringify({ op: "commit", tag: ' + JSON.stringify(tag) + ', threadId, key }) + "\\n"); }\nexport async function buildSkillIndex() {}\n';
      const sha = createHash('sha256').update(code).digest('hex');
      writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), code, { mode: 0o644 });
      return sha;
    };

    const shaV1 = makeLib('v1', 'email-triage');
    const shaV2 = makeLib('v2', 'calendar-sync', { bootDelayMs: 180, warmDelayMs: 40 });
    const shaV3 = makeLib('v3', 'deploy-service', { bootDelayMs: 180, warmDelayMs: 40, resolveDelayMs: 60, touchBarrierOnMsg: 'inflight turn during v3 to v4 swap' });
    const shaV4 = makeLib('v4', 'invoice-draft', { waitForBarrierInWarm: true });
    const shaV5 = makeLib('v5', 'superseded-mid-warm', { bootDelayMs: 350, warmDelayMs: 50 });
    const shaV6 = makeLib('v6', 'final-target', { bootDelayMs: 120, warmDelayMs: 20 });
    const shaMissing = 'f'.repeat(64);

    const st = readState(b);
    st.library_sha256 = shaV1;
    writeFileSync(statePath(b), JSON.stringify(st, null, 2));

    const script = join(b.root, 'drive-reload-v17.mjs');
    writeFileSync(script, String.raw`
import { pathToFileURL } from 'node:url';
import { createHook } from 'node:async_hooks';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const aliveWorkers = new Set();
const hook = createHook({
  init(id, type) { if (type === 'WORKER') aliveWorkers.add(id); },
  destroy(id) { aliveWorkers.delete(id); },
}).enable();

const [dir, stPath, fixturePath, cfgJson] = process.argv.slice(2);
const cfg = JSON.parse(cfgJson);
const real = JSON.parse(readFileSync(fixturePath, 'utf8'));
const m = (await import(pathToFileURL(join(dir, 'index.js')).href)).default;
const h = {};
m.register({ on: (e, f) => { h[e] = f; } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const atomicWriteState = (obj) => {
  const tmp = stPath + '.tmp-' + Math.random().toString(16).slice(2);
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, stPath);
};
const ownerTurn = (text, id) => h.before_prompt_build(
  { prompt: text, messages: [] },
  { ...real.first_turn.ctx, runId: 'r-' + id, sessionKey: 'agent:main:main', senderId: 'owner-1', trigger: 'user', inputProvenance: { kind: 'external_user' }, hookInvocation: { assertActive() {} } },
);
const strangerTurn = (text, id) => h.before_prompt_build(
  { prompt: text, messages: [] },
  { ...real.first_turn.ctx, runId: 'r-' + id, sessionKey: 'agent:main:main', senderId: 'stranger-1', trigger: 'user', inputProvenance: { kind: 'external_user' }, hookInvocation: { assertActive() {} } },
);
const hasMarker = (op, tag) => {
  try { return readFileSync(cfg.marker, 'utf8').split('\n').some((l) => l && JSON.parse(l).op === op && JSON.parse(l).tag === tag); } catch { return false; }
};
const waitUntil = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(15); }
  return fn();
};

await waitUntil(() => hasMarker('warm', 'v1') && aliveWorkers.size === 1);

// 1. Warm turn on v1.
const t1 = await ownerTurn('triage the inbox one', 't1');
const t1Warm = await ownerTurn('triage the inbox two', 't1b');

// 2. Metadata-only atomic rewrite (gbrain_version + updated_at + refreshed_at + operator_rule; same library_sha256).
const sMeta = JSON.parse(readFileSync(stPath, 'utf8'));
sMeta.gbrain_version = '9.9.9.1';
sMeta.updated_at = '2026-12-05T00:00:00Z';
sMeta.refreshed_at = '2026-12-05T00:00:01Z';
sMeta.agents.main.operator_rule = 'Check notes first.';
atomicWriteState(sMeta);
await waitUntil(() => aliveWorkers.size === 1);
const t2Meta = await ownerTurn('triage after metadata reload', 't2');
const t2Stranger = await strangerTurn('stranger after metadata reload', 't2s');
const workersAfterMeta = aliveWorkers.size;

// 3. Worker-affecting rewrite (v1 -> v2 with 220ms boot+warm delay > 100ms deadline):
//    Immediate hot turn at 0ms must NOT time out (served by warm v1 while v2 pre-warms asynchronously).
const sV2 = JSON.parse(readFileSync(stPath, 'utf8'));
sV2.gbrain_version = '9.9.9.2';
sV2.library_sha256 = cfg.shaV2;
atomicWriteState(sV2);
const t3Immediate = await ownerTurn('hot turn during v2 prewarm', 't3');
await waitUntil(() => hasMarker('warm', 'v2') && aliveWorkers.size === 1);
const t4AfterV2Swap = await ownerTurn('turn after v2 swap', 't4');
const workersAfterV2 = aliveWorkers.size;

// 4. Proactive file-watch pre-warm (v2 -> v3 with 220ms boot+warm delay):
//    Idle wait with NO intervening turn, then first turn lands directly on warm v3 under 100ms.
const sV3 = JSON.parse(readFileSync(stPath, 'utf8'));
sV3.gbrain_version = '9.9.9.3';
sV3.library_sha256 = cfg.shaV3;
atomicWriteState(sV3);
await waitUntil(() => hasMarker('warm', 'v3') && aliveWorkers.size === 1);
const t5ProactiveV3 = await ownerTurn('first turn after watch prewarm v3', 't5');
const workersAfterV3 = aliveWorkers.size;

// 5. In-flight turn on v3 strictly overlapping v4's atomic swap via barrier:
//    v4 boots and pauses in warm until v3 starts resolving, then v4 swaps in mid-flight while v3 finishes & commits cleanly.
const sV4 = JSON.parse(readFileSync(stPath, 'utf8'));
sV4.library_sha256 = cfg.shaV4;
atomicWriteState(sV4);
await waitUntil(() => hasMarker('boot', 'v4'));
const t6Inflight = await ownerTurn('inflight turn during v3 to v4 swap', 't6-inflight');
await waitUntil(() => hasMarker('warm', 'v4') && aliveWorkers.size === 1);
const t7AfterV4 = await ownerTurn('turn on v4 after inflight drain', 't7');
const t7Stranger = await strangerTurn('stranger after swap', 't7s');
const workersAfterV4 = aliveWorkers.size;

// 6. Rapid churn (v4 -> v5 -> v6 while v5 is mid-warm):
//    Superseded v5 must terminate cleanly; v6 wins; active workers === 1.
const sV5 = JSON.parse(readFileSync(stPath, 'utf8'));
sV5.library_sha256 = cfg.shaV5;
atomicWriteState(sV5);
await waitUntil(() => aliveWorkers.size >= 2);
const sV6 = JSON.parse(readFileSync(stPath, 'utf8'));
sV6.library_sha256 = cfg.shaV6;
atomicWriteState(sV6);
await waitUntil(() => hasMarker('warm', 'v6') && aliveWorkers.size === 1);
const t8AfterChurn = await ownerTurn('turn after rapid churn', 't8');
const workersAfterChurn = aliveWorkers.size;

// 7. Revert while staging (v6 -> v5 mid-warm -> back to v6): keeps warm v6, drops staging v5 cleanly.
const sBackV5 = JSON.parse(readFileSync(stPath, 'utf8'));
sBackV5.library_sha256 = cfg.shaV5;
atomicWriteState(sBackV5);
await waitUntil(() => aliveWorkers.size >= 2);
atomicWriteState(sV6);
await waitUntil(() => aliveWorkers.size === 1);
const t9AfterRevert = await ownerTurn('turn after revert to v6', 't9');
const workersAfterRevert = aliveWorkers.size;

// 8. Integrity refusal fail-open on missing replacement library: logs error, drops stale worker, leaks 0 workers.
const sBad = JSON.parse(readFileSync(stPath, 'utf8'));
sBad.library_sha256 = cfg.shaMissing;
atomicWriteState(sBad);
await waitUntil(() => aliveWorkers.size === 0);
const t10Bad = await ownerTurn('turn after missing replacement lib', 't10');
await waitUntil(() => aliveWorkers.size === 0);
const workersAfterBad = aliveWorkers.size;

// Wait for async daily log appends to flush before exit.
await waitUntil(() => {
  try { return readFileSync(cfg.logFile, 'utf8').includes('skill_resolver_library_missing'); } catch { return false; }
});
hook.disable();
console.log(JSON.stringify({
  t1, t1Warm, t2Meta, t2Stranger, workersAfterMeta,
  t3Immediate, t4AfterV2Swap, workersAfterV2,
  t5ProactiveV3, workersAfterV3,
  t6Inflight, t7AfterV4, t7Stranger, workersAfterV4,
  t8AfterChurn, workersAfterChurn,
  t9AfterRevert, workersAfterRevert,
  t10Bad, workersAfterBad,
}));
process.exit(0);
`);

    const beforeLogs = existsSync(join(gbrainHome(b), 'skill-index', 'logs')) ? logLines(b).length : 0;
    const run = Bun.spawnSync([
      NODE!, script, pluginDir(b), statePath(b),
      join(import.meta.dir, 'fixtures', 'openclaw-hook-events.json'),
      JSON.stringify({ shaV1, shaV2, shaV3, shaV4, shaV5, shaV6, shaMissing, marker, logFile: join(gbrainHome(b), 'skill-index', 'logs', 'openclaw-' + new Date().toISOString().slice(0, 10) + '.jsonl') }),
    ], {
      env: { PATH: b.env.PATH!, HOME: b.home, GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '100' },
      stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const res = JSON.parse(run.stdout.toString().trim().split('\n').at(-1)!);
    const events = readFileSync(marker, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { op: string; tag: string; threadId: number; msg?: string });
    const rows = logLines(b).slice(beforeLogs);

    // 1 & 2. Metadata-only rewrite kept the exact same worker threadId (1 boot of v1, zero respawn) and applied operator_rule + non-owner withdrawal.
    const v1Boots = events.filter((e) => e.op === 'boot' && e.tag === 'v1');
    expect(v1Boots).toHaveLength(1);
    const rT1 = events.find((e) => e.op === 'resolve' && e.msg === 'triage the inbox one');
    const rT2 = events.find((e) => e.op === 'resolve' && e.msg === 'triage after metadata reload');
    expect(rT1?.threadId).toBeDefined();
    expect(rT2?.threadId).toBe(rT1!.threadId);
    expect(res.t2Meta?.appendContext).toContain('email-triage');
    expect(res.t2Meta?.appendSystemContext).toContain('Check notes first.');
    expect(res.t2Stranger?.appendSystemContext).toContain('<owner_context_withdrawn>');
    expect(res.workersAfterMeta).toBe(1);

    // 3. Hot turn during v2 pre-warm succeeded immediately on v1 (no timeout!), then swapped cleanly to v2 with 1 active worker.
    expect(res.t3Immediate?.appendContext).toContain('email-triage');
    expect(res.t4AfterV2Swap?.appendContext).toContain('calendar-sync');
    const rT4 = events.find((e) => e.op === 'resolve' && e.msg === 'turn after v2 swap');
    expect(rT4?.threadId).not.toBe(rT1!.threadId);
    expect(res.workersAfterV2).toBe(1);

    // 4. Proactive watch pre-warm swapped v3 off the turn path: first turn hit v3 under 100ms with zero timeout.
    expect(res.t5ProactiveV3?.appendContext).toContain('deploy-service');
    expect(res.workersAfterV3).toBe(1);

    // 5. In-flight turn on v3 overlapped v4's swap (v4 warmed before v3 finished resolving), completed + committed cleanly, v4 took over, and v3 terminated cleanly; stranger still withdrawn.
    const idxV4Warm = events.findIndex((e) => e.op === 'warm' && e.tag === 'v4');
    const idxV3InflightDone = events.findIndex((e) => e.op === 'resolve' && e.msg === 'inflight turn during v3 to v4 swap');
    expect(idxV4Warm).toBeGreaterThan(-1);
    expect(idxV3InflightDone).toBeGreaterThan(idxV4Warm);
    expect(events.filter((e) => e.op === 'commit' && e.tag === 'v3').length).toBeGreaterThanOrEqual(2);
    expect(res.t6Inflight?.appendContext).toContain('deploy-service');
    expect(res.t7AfterV4?.appendContext).toContain('invoice-draft');
    expect(res.t7Stranger?.appendSystemContext).toContain('<owner_context_withdrawn>');
    expect(res.workersAfterV4).toBe(1);

    // 6 & 7. Rapid churn (v4 -> v5 -> v6) and mid-warm revert (v6 -> v5 -> v6) left exactly 1 worker on v6.
    expect(res.t8AfterChurn?.appendContext).toContain('final-target');
    expect(res.workersAfterChurn).toBe(1);
    const rT8 = events.find((e) => e.op === 'resolve' && e.msg === 'turn after rapid churn');
    const rT9 = events.find((e) => e.op === 'resolve' && e.msg === 'turn after revert to v6');
    expect(rT9?.threadId).toBe(rT8!.threadId);
    expect(res.t9AfterRevert?.appendContext).toContain('final-target');
    expect(res.workersAfterRevert).toBe(1);

    // 8. Missing replacement library failed open, logged refusal, dropped stale worker, and leaked 0 workers.
    expect(res.t10Bad?.appendContext).toBeUndefined();
    expect(res.workersAfterBad).toBe(0);
    expect(rows.some((r) => r.code === 'skill_resolver_library_missing')).toBe(true);

    // Zero resolve timeouts across every valid turn (metadata reload, immediate reload, proactive reload, in-flight swap, churn, revert).
    const timeoutRows = rows.filter((r) => r.outcome === 'timeout' || r.code === 'skill_resolve_timeout');
    expect(timeoutRows).toEqual([]);
  });

  test('real bundled resolver library upgrade reload incurs zero 100 ms timeouts on immediate and post-swap turns (GST-5117)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const st0 = readState(b);
    const origBytes = readFileSync(join(gbrainHome(b), 'lib', st0.library_sha256 + '.mjs'), 'utf8');
    // Simulate a patch-version rebuild of the real 1.4+ MB bundle whose SHA-256 changes.
    const nextBytes = origBytes + '\n// simulated version bump\n';
    const nextSha = createHash('sha256').update(nextBytes).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', nextSha + '.mjs'), nextBytes, { mode: 0o644 });

    const logDir = join(gbrainHome(b), 'skill-index', 'logs');
    const before = existsSync(logDir) ? logLines(b).length : 0;
    const script = join(b.root, 'drive-real-bundle-reload.mjs');
    writeFileSync(script, String.raw`
import { pathToFileURL } from 'node:url';
import { createHook } from 'node:async_hooks';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const aliveWorkers = new Set();
let createdWorkers = 0;
const hook = createHook({
  init(id, type) { if (type === 'WORKER') { aliveWorkers.add(id); createdWorkers += 1; } },
  destroy(id) { aliveWorkers.delete(id); },
}).enable();
const [dir, stPath, fixturePath, nextSha, logDirPath, targetLogCount] = process.argv.slice(2);
const real = JSON.parse(readFileSync(fixturePath, 'utf8'));
const m = (await import(pathToFileURL(join(dir, 'index.js')).href)).default;
const h = {};
m.register({ on: (e, f) => { h[e] = f; } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(15); }
  return fn();
};
const logLineCount = () => {
  try { return readdirSync(logDirPath).filter((f) => f.startsWith('openclaw-')).reduce((n, f) => n + readFileSync(join(logDirPath, f), 'utf8').split('\n').filter(Boolean).length, 0); } catch { return 0; }
};
const turn = (text, id) => h.before_prompt_build(
  { prompt: text, messages: [] },
  { ...real.first_turn.ctx, runId: 'rb-' + id, sessionKey: 'agent:main:rb-' + id, trigger: 'user', inputProvenance: { kind: 'external_user' }, hookInvocation: { assertActive() {} } },
);
// Wait for initial real 1.4+ MB bundle load + catalog warm via a readiness probe before measuring steady-state reload turns.
await waitUntil(() => createdWorkers >= 1);
let probe = 0;
let bootReady = false;
const bootEnd = Date.now() + 8000;
while (Date.now() < bootEnd) {
  const res = await turn('triage the email inbox', 'boot-' + (++probe));
  if (res && typeof res.appendContext === 'string' && res.appendContext.includes('email-triage')) { bootReady = true; break; }
  await sleep(25);
}
if (!bootReady) throw new Error('initial real bundle worker failed to warm within 8s');
await waitUntil(() => logLineCount() >= Number(targetLogCount) - 3 + probe);
const steadyBefore = logLineCount();
const r1 = await turn('triage the email inbox', '1');
const st = JSON.parse(readFileSync(stPath, 'utf8'));
st.gbrain_version = '9.9.9.9';
st.library_sha256 = nextSha;
const tmp = stPath + '.tmp-real';
writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n', { mode: 0o600 });
renameSync(tmp, stPath);
// Immediate hot turn right after atomic state rewrite (0 ms wait), then wait for replacement swap + old-worker exit.
const r2 = await turn('sync the calendar events', '2');
await waitUntil(() => createdWorkers >= 2 && aliveWorkers.size === 1);
const r3 = await turn('deploy the service to production', '3');
await waitUntil(() => logLineCount() >= steadyBefore + 3);
hook.disable();
console.log(JSON.stringify({ r1, r2, r3, createdWorkers, aliveAfter: aliveWorkers.size, steadyBefore }));
process.exit(0);
`);
    const run = Bun.spawnSync([
      NODE!, script, pluginDir(b), statePath(b),
      join(import.meta.dir, 'fixtures', 'openclaw-hook-events.json'),
      nextSha, logDir, String(before + 3),
    ], {
      env: { PATH: b.env.PATH!, HOME: b.home, GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '100' },
      stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const out = JSON.parse(run.stdout.toString().trim().split('\n').at(-1)!);
    expect(out.r1?.appendContext).toContain('email-triage');
    expect(out.r2?.appendContext).toContain('calendar-sync');
    expect(out.r3?.appendContext).toContain('deploy-service');
    expect(out.createdWorkers).toBe(2);
    expect(out.aliveAfter).toBe(1);
    const steadyRows = logLines(b).slice(out.steadyBefore).filter((r) => r.session_class !== undefined);
    expect(steadyRows).toHaveLength(3);
    expect(steadyRows.filter((r) => r.outcome === 'timeout' || r.code === 'skill_resolve_timeout')).toEqual([]);
  });

  test('async reload fences stale-worker rebuilds, drains slow commits before retirement, and falls back after repeated staging timeouts (GST-5117)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const libDir = join(gbrainHome(b), 'lib');
    const marker = join(b.root, 'reload-hardening.jsonl');
    const gateV2 = join(b.root, 'v2-warm.gate');

    const writeFakeLib = (tag: string, skill: string, opts: { commitDelayMs?: number; staleIndex?: boolean; waitGate?: string; hangWarm?: boolean } = {}) => {
      const src = [
        "import { appendFileSync, existsSync } from 'node:fs';",
        "import { threadId } from 'node:worker_threads';",
        'const TAG = ' + JSON.stringify(tag) + ';',
        'const SKILL = ' + JSON.stringify(skill) + ';',
        'const MARKER = ' + JSON.stringify(marker) + ';',
        'const COMMIT_DELAY = ' + (opts.commitDelayMs ?? 0) + ';',
        'const STALE_INDEX = ' + (opts.staleIndex ? 'true' : 'false') + ';',
        'const WAIT_GATE = ' + JSON.stringify(opts.waitGate ?? '') + ';',
        'const HANG_WARM = ' + (opts.hangWarm ? 'true' : 'false') + ';',
        "const mark = (op, extra = {}) => appendFileSync(MARKER, JSON.stringify({ op, tag: TAG, threadId, ...extra }) + '\\n');",
        'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
        "mark('boot');",
        'export const GBRAIN_VERSION = ' + JSON.stringify('9.9.' + tag) + ';',
        'export function openCatalog() {',
        '  return {',
        '    async resolve(input) {',
        "      if (input.message === 'ok' && input.shadow) {",
        "        if (HANG_WARM) { mark('warm_hang'); await new Promise(() => {}); }",
        '        if (WAIT_GATE) { const end = Date.now() + 4000; while (Date.now() < end && !existsSync(WAIT_GATE)) await sleep(10); }',
        "        mark('warm');",
        '        return { output: { suggestions: [], deduped: [], gbrain_version: GBRAIN_VERSION }, shadowOutput: { suggestions: [], deduped: [], gbrain_version: GBRAIN_VERSION } };',
        '      }',
        "      mark('resolve', { msg: input.message });",
        "      const out = { block: '<relevant_skills>\\n- ' + SKILL + '\\n</relevant_skills>', suggestions: [{ name: SKILL, match_strength: 'strong' }], deduped: [], gbrain_version: GBRAIN_VERSION, ...(STALE_INDEX ? { meta: { index_stale: true } } : {}) };",
        "      return { output: out, shadowOutput: out, pending: { key: 'k-' + TAG, delta: { msg: input.message } } };",
        '    },',
        '    close() {},',
        '  };',
        '}',
        'export async function resolveSkills(input) { return openCatalog().resolve(input); }',
        'export async function commitSessionAsync(_h, key, delta) {',
        "  mark('commit_start', { key, msg: delta?.msg });",
        '  if (COMMIT_DELAY > 0) await sleep(COMMIT_DELAY);',
        "  mark('commit_done', { key, msg: delta?.msg });",
        '}',
        "export async function buildSkillIndex(req) { mark('rebuild', { catalog: req?.catalog }); throw Object.assign(new Error('test_stub'), { code: 'test_stub' }); }",
      ].join('\n');
      const sha = createHash('sha256').update(src).digest('hex');
      writeFileSync(join(libDir, sha + '.mjs'), src, { mode: 0o644 });
      return sha;
    };

    const shaV1 = writeFakeLib('v1', 'email-triage', { commitDelayMs: 260, staleIndex: true });
    const shaV2 = writeFakeLib('v2', 'calendar-sync', { waitGate: gateV2 });
    const shaHang = writeFakeLib('hang', 'deploy-service', { hangWarm: true });
    const st0 = readState(b);
    st0.library_sha256 = shaV1;
    writeFileSync(statePath(b), JSON.stringify(st0, null, 2) + '\n', { mode: 0o600 });

    const script = join(b.root, 'drive-reload-hardening.mjs');
    writeFileSync(script, [
      "import { pathToFileURL } from 'node:url';",
      "import { createHook } from 'node:async_hooks';",
      "import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const aliveWorkers = new Set();',
      'const hook = createHook({',
      "  init(id, type) { if (type === 'WORKER') aliveWorkers.add(id); },",
      '  destroy(id) { aliveWorkers.delete(id); },',
      '}).enable();',
      'const [dir, stPath, fixturePath, cfgJson] = process.argv.slice(2);',
      'const cfg = JSON.parse(cfgJson);',
      "const real = JSON.parse(readFileSync(fixturePath, 'utf8'));",
      "const m = (await import(pathToFileURL(join(dir, 'index.js')).href)).default;",
      'const h = {};',
      'm.register({ on: (e, f) => { h[e] = f; } });',
      'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
      "const readEvents = () => { try { return readFileSync(cfg.marker, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };",
      "const waitUntil = async (fn, label = '', ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(15); } throw new Error('waitUntil timeout: ' + label + ' alive=' + aliveWorkers.size + ' ev=' + JSON.stringify(readEvents())); };",
      "const atomicWriteState = (obj) => { const tmp = stPath + '.tmp-' + Math.random().toString(16).slice(2); writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\\n', { mode: 0o600 }); renameSync(tmp, stPath); };",
      'const ownerTurn = (text, id) => h.before_prompt_build(',
      '  { prompt: text, messages: [] },',
      "  { ...real.first_turn.ctx, runId: 'rh-' + id, sessionKey: 'agent:main:rh-' + id, trigger: 'user', inputProvenance: { kind: 'external_user' }, hookInvocation: { assertActive() {} } },",
      ');',
      "await waitUntil(() => readEvents().some((e) => e.op === 'warm' && e.tag === 'v1'));",
      "const sV2 = JSON.parse(readFileSync(stPath, 'utf8'));",
      'sV2.library_sha256 = cfg.shaV2;',
      'atomicWriteState(sV2);',
      "await waitUntil(() => readEvents().some((e) => e.op === 'boot' && e.tag === 'v2'));",
      "const tStale = await ownerTurn('stale turn during upgrade', '1');",
      'h.skill_changed();',
      "await waitUntil(() => readEvents().some((e) => e.op === 'commit_start' && e.tag === 'v1' && e.msg === 'stale turn during upgrade'));",
      "writeFileSync(cfg.gateV2, 'go\\n');",
      "await waitUntil(() => readEvents().some((e) => e.op === 'warm' && e.tag === 'v2') && aliveWorkers.size === 1);",
      "await waitUntil(() => readEvents().some((e) => e.op === 'rebuild' && e.tag === 'v2'));",
      "const tOnV2 = await ownerTurn('turn on v2', '2');",
      "const sHang = JSON.parse(readFileSync(stPath, 'utf8'));",
      'sHang.library_sha256 = cfg.shaHang;',
      'atomicWriteState(sHang);',
      "await waitUntil(() => readEvents().filter((e) => e.op === 'warm_hang').length >= 1);",
      'await waitUntil(() => aliveWorkers.size === 1);',
      "const tDuringBackoff = await ownerTurn('turn during staging backoff 1', '3');",
      '// gstack-timing-ok: exercises real 1s -> 2s exponential staging backoff window',
      'await sleep(1100);',
      "await ownerTurn('trigger staging attempt 2', '4');",
      "await waitUntil(() => readEvents().filter((e) => e.op === 'warm_hang').length >= 2);",
      'const tHang2 = Date.now();',
      'await waitUntil(() => aliveWorkers.size === 1);',
      '// gstack-timing-ok: anchor mid-backoff check to warm_hang #2 timestamp so slow teardown cannot overshoot 2s backoff',
      'const toMid = Math.max(0, 900 - (Date.now() - tHang2));',
      'if (toMid > 0) await sleep(toMid);',
      "await ownerTurn('turn inside 2s backoff', '5');",
      '// gstack-timing-ok: brief settle to observe no premature respawn inside 2s backoff',
      'await sleep(80);',
      "const hangsAtMidBackoff = readEvents().filter((e) => e.op === 'warm_hang').length;",
      '// gstack-timing-ok: waits past the 2s staging backoff window anchored to warm_hang #2',
      'const toEnd = Math.max(0, 2350 - (Date.now() - tHang2));',
      'if (toEnd > 0) await sleep(toEnd);',
      'h.skill_changed();',
      "await ownerTurn('trigger staging attempt 3', '6');",
      "await waitUntil(() => readEvents().filter((e) => e.op === 'warm_hang').length >= 3);",
      'await waitUntil(() => aliveWorkers.size === 0);',
      "const tColdSwap = await ownerTurn('cold swap onto hang lib', '7');",
      "await waitUntil(() => readEvents().some((e) => e.op === 'resolve' && e.tag === 'hang'));",
      "await waitUntil(() => readEvents().some((e) => e.op === 'rebuild' && e.tag === 'hang'));",
      '// 3. Deleting the state file (uninstall / --skill-loading off) retires the primary worker after the 250ms confirmation grace.',
      'unlinkSync(stPath);',
      'await waitUntil(() => aliveWorkers.size === 0);',
      'const workersAfterDelete = aliveWorkers.size;',
      'hook.disable();',
      'console.log(JSON.stringify({ tStale, tOnV2, tDuringBackoff, hangsAtMidBackoff, tColdSwap, workersAfterDelete }));',
      'process.exit(0);',
    ].join('\n'));

    const beforeLogs = existsSync(join(gbrainHome(b), 'skill-index', 'logs')) ? logLines(b).length : 0;
    const run = Bun.spawnSync([
      NODE!, script, pluginDir(b), statePath(b),
      join(import.meta.dir, 'fixtures', 'openclaw-hook-events.json'),
      JSON.stringify({ shaV2, shaHang, marker, gateV2 }),
    ], {
      env: { PATH: b.env.PATH!, HOME: b.home, GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '100', GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_DEBOUNCE_MS: '0', GBRAIN_TEST_OPENCLAW_STAGING_TIMEOUT_MS: '150' },
      stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const out = JSON.parse(run.stdout.toString().trim().split('\n').at(-1)!);
    const events = readFileSync(marker, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { op: string; tag: string; msg?: string });
    const rows = logLines(b).slice(beforeLogs);

    expect(out.tStale?.appendContext).toContain('email-triage');
    expect(events.filter((e) => e.op === 'rebuild' && e.tag === 'v1')).toEqual([]);
    expect(events.some((e) => e.op === 'rebuild' && e.tag === 'v2')).toBe(true);
    const idxV2Warm = events.findIndex((e) => e.op === 'warm' && e.tag === 'v2');
    const idxV1CommitDone = events.findIndex((e) => e.op === 'commit_done' && e.tag === 'v1' && e.msg === 'stale turn during upgrade');
    expect(idxV2Warm).toBeGreaterThan(-1);
    expect(idxV1CommitDone).toBeGreaterThan(idxV2Warm);
    expect(out.tOnV2?.appendContext).toContain('calendar-sync');

    expect(out.tDuringBackoff?.appendContext).toContain('calendar-sync');
    expect(out.hangsAtMidBackoff).toBe(2);
    expect(out.tColdSwap?.appendContext).toContain('deploy-service');
    expect(events.some((e) => e.op === 'rebuild' && e.tag === 'hang')).toBe(true);
    expect(out.workersAfterDelete).toBe(0);
    expect(rows.filter((r) => r.code === 'skill_resolver_worker_stuck').length).toBeGreaterThanOrEqual(3);
  });

  test('doctor v16 outdated-plugin warning names async worker reload without claiming the legacy 50 ms deadline (GST-5117)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const index = join(pluginDir(b), 'index.js');
    const current = 'const PLUGIN_VERSION = "' + OPENCLAW_SKILL_PLUGIN_CODE_VERSION + '";';
    writeFileSync(index, readFileSync(index, 'utf8').replace(current, 'const PLUGIN_VERSION = "' + OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION + '";'));
    const d = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(d).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_plugin_outdated', openclaw: { loader_version: OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION } } });
    expect(d.message).toContain('pre-warming replacements asynchronously');
    expect(d.message).not.toContain(`keeps the ${WARM_DEADLINE_MS} ms deadline`);
  });

  test('activation observer writes skill-activated.json for known skill reads only and STALE_CAUSE_MAP maps @gskills/core reasons (GST-5215)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    // Verify STALE_CAUSE_MAP in generated worker.js carries the three @gskills/core reasons
    const workerSrc = readFileSync(join(pluginDir(b), 'worker.js'), 'utf8');
    expect(workerSrc).toContain("bundled_content_changed: 'bundled_content_changed'");
    expect(workerSrc).toContain("picker_prompt_changed: 'picker_prompt_changed'");
    expect(workerSrc).toContain("tokenizer_changed: 'tokenizer_changed'");

    const state = JSON.parse(readFileSync(statePath(b), 'utf8')) as { agents: { main: { skill_files: Record<string, string> } } };
    const skillEntries = Object.entries(state.agents.main.skill_files);
    expect(skillEntries.length).toBeGreaterThanOrEqual(2);
    const [knownName1] = skillEntries[0]!;
    const [knownName2, knownPath2] = skillEntries[1]!;
    const knownName3 = skillEntries[2]?.[0];

    drive(b, [
      // Skipped automated cron/heartbeat turns followed by a known skill read must NOT activate the skill
      ['turn', { text: 'nightly cron job', session: 'agent:main:cron:nightly', ctx: { trigger: 'cron' } }],
      ['tool', { session: 'agent:main:cron:nightly', event: { toolName: 'skills_read', params: { name: knownName3 ?? 'errored-skill' } } }],
      ['turn', { text: 'heartbeat ping', session: 'agent:main:main', ctx: { trigger: 'heartbeat' } }],
      ['tool', { session: 'agent:main:main', event: { toolName: 'skills_read', params: { name: knownName3 ?? 'errored-skill' } } }],
      // Tool read on an unrecognized session with no prior human turn must NOT activate
      ['tool', { session: 'agent:main:unseen', event: { toolName: 'skills_read', params: { name: knownName3 ?? 'errored-skill' } } }],
      // Subsequent human turn restores human classification on main
      ['turn', { text: 'hello from human', session: 'agent:main:main' }],
      // Known skill read via skills_read -> recorded
      ['read', { session: 'agent:main:main', name: knownName1 }],
      // Second known skill read via fs read(path) -> recorded
      ['tool', { session: 'agent:main:main', event: { toolName: 'read', params: { path: knownPath2 } } }],
      // Errored call on a REAL known skill (if 3rd exists) or unknown -> ignored
      ['tool', { session: 'agent:main:main', event: { toolName: 'skills_read', params: { name: knownName3 ?? 'errored-skill' }, error: 'ENOENT' } }],
      // Unknown skill / unrelated file -> ignored
      ['read', { session: 'agent:main:main', name: 'nonexistent-skill-xyz' }],
      ['tool', { session: 'agent:main:main', event: { toolName: 'read', params: { path: '/tmp/unrelated-readme.md' } } }],
      ['sleep', { ms: 400 }],
    ]);

    const actFile = join(gbrainHome(b), 'skill-activated.json');
    expect(existsSync(actFile)).toBe(true);
    const act = JSON.parse(readFileSync(actFile, 'utf8')) as {
      skill_activated: number;
      since: string;
      harnesses: Record<string, { since: string; last: string; observable: boolean }>;
      skills: Record<string, { last: string; days: number }>;
    };
    expect(act.skill_activated).toBe(1);
    expect(act.harnesses.openclaw).toMatchObject({ observable: true });
    expect(act.harnesses.openclaw!.last).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(act.skills[knownName1]).toMatchObject({ days: 1 });
    expect(act.skills[knownName2]).toMatchObject({ days: 1 });
    if (knownName3) expect(act.skills[knownName3]).toBeUndefined();
    expect(act.skills['errored-skill']).toBeUndefined();
    expect(act.skills['nonexistent-skill-xyz']).toBeUndefined();

    // Doctor flags pre-activation v17 installs as outdated so operators rerun setup & restart
    const index = join(pluginDir(b), 'index.js');
    const current = 'const PLUGIN_VERSION = "' + OPENCLAW_SKILL_PLUGIN_CODE_VERSION + '";';
    writeFileSync(index, readFileSync(index, 'utf8').replace(current, 'const PLUGIN_VERSION = "' + OPENCLAW_ASYNC_RELOAD_PLUGIN_VERSION + '";'));
    const d = JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(d).toMatchObject({ status: 'warn', details: { code: 'skill_resolver_plugin_outdated', openclaw: { loader_version: OPENCLAW_ASYNC_RELOAD_PLUGIN_VERSION } } });
    expect(d.message).toContain('skill-activated.json');
  });
});
