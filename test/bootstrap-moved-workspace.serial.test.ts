/**
 * The hooks push only the workspace folder the install receipt names (#8427). When that folder is renamed or moved the
 * pushes stop, so the session start and doctor must say so and name the command that records the new folder.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapDoctorChecks } from '../src/commands/doctor.ts';
import { runHook } from '../src/commands/hook.ts';
import { attachWorkspace } from '../src/core/bootstrap/attach.ts';
import { readReceipt, writeReceipt } from '../src/core/bootstrap/format.ts';
import type { RepoReceipt } from '../src/core/bootstrap/repo.ts';
import { pushStatusPathForRoot } from '../src/core/workspace-push.ts';

const ENV_KEYS = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_HOOKS', 'GBRAIN_HOOK_LANE',
  'GBRAIN_STOP_PUSH', 'GBRAIN_STOP_PUSH_DEBOUNCE_MIN', 'CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_REMOTE_SESSION_ID'] as const;
const REPO_URL = 'https://github.com/alice/agent-notes';
let tmp: string;
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gb-moved-ws-')));
  home = join(tmp, '.gbrain');
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.GBRAIN_HOME = tmp;
  mkdirSync(join(home, 'bootstrap'), { recursive: true });
});

afterEach(() => {
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  rmSync(tmp, { recursive: true, force: true });
});

/** A Git checkout with an agent manifest, a private origin and one unsaved note. */
function agentCheckout(name: string, agentName = 'alice-agent'): string {
  const ws = join(tmp, name);
  mkdirSync(ws, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: ws });
  execFileSync('git', ['-C', ws, 'remote', 'add', 'origin', REPO_URL]);
  writeFileSync(join(ws, 'agent.json'), JSON.stringify({ format_version: 1, initialized: true, agent_name: agentName,
    created_by: 'test', created_at: '2026-01-01T00:00:00.000Z', source_id: 'workspace' }));
  writeFileSync(join(ws, 'MEMORY.md'), '# Memory\n\nThe demo moved to Thursday.\n');
  return ws;
}

/** A workspace this machine set up, whose last push worked an hour ago. */
function setUpWorkspace(name: string): string {
  const ws = agentCheckout(name);
  writeReceipt(home, { receipt_version: 1, workspace_dir: ws, source_id: 'workspace', agent_name: 'alice-agent', created_at: '2026-01-01T00:00:00.000Z',
    created_by: 'test', brain_created_by_bootstrap: false, created_paths: [], registrations: [],
    repo_url: execFileSync('git', ['-C', ws, 'remote', 'get-url', 'origin']).toString().trim() } as RepoReceipt);
  writeFileSync(pushStatusPathForRoot(ws), JSON.stringify({ ts: new Date(Date.now() - 3_600_000).toISOString(), ok: true, repoRoot: ws }));
  return ws;
}

async function hook(event: 'session-start' | 'stop', cwd: string): Promise<{ out: string; pushed: string[] }> {
  let out = '';
  const pushed: string[] = [];
  expect(await runHook([event], { write: (s: string) => { out += s; }, spawnPush: (root: string) => { pushed.push(root); },
    stdin: JSON.stringify({ session_id: 'sess-moved', cwd }), cwd })).toBe(0);
  return { out, pushed };
}

async function pushHealth(cwd: string) {
  const at = spyOn(process, 'cwd').mockReturnValue(cwd);
  try {
    return (await bootstrapDoctorChecks(null)).find(c => c.name === 'bootstrap_push_health');
  } finally {
    at.mockRestore();
  }
}

describe('an agent workspace that was renamed after setup', () => {
  test('the session start says that nothing is pushed and names the command', async () => {
    const from = setUpWorkspace('agent');
    const to = join(tmp, 'agent-renamed');
    renameSync(from, to);
    const { out, pushed } = await hook('session-start', to);
    expect(pushed).toEqual([]); // #8427: the receipt does not name this folder
    expect(out).toContain('gbrain bootstrap attach');
    expect(out).toContain(to);
  });

  test('from a folder inside it, and after its parent was renamed, the session start still names the workspace', async () => {
    mkdirSync(join(tmp, 'work'));
    setUpWorkspace(join('work', 'agent'));
    renameSync(join(tmp, 'work'), join(tmp, 'work-renamed'));
    const to = join(tmp, 'work-renamed', 'agent');
    mkdirSync(join(to, 'memory'));
    expect((await hook('session-start', join(to, 'memory'))).out).toContain(`gbrain bootstrap attach\` in ${to}`);
  });

  test('doctor warns instead of reporting push health as ok, in the renamed folder and from any other', async () => {
    const from = setUpWorkspace('agent');
    const to = join(tmp, 'agent-renamed');
    renameSync(from, to);
    const inside = await pushHealth(to);
    expect(inside?.status).toBe('warn');
    expect(inside?.message).toContain(`gbrain bootstrap attach\` in ${to}`);
    const elsewhere = await pushHealth(tmp);
    expect(elsewhere?.status).toBe('warn');
    expect(elsewhere?.message).toContain(from);
    expect(elsewhere?.message).toContain('gbrain bootstrap attach');
  });

  test('doctor keeps the failed push of another workspace beside the warning', async () => {
    const from = setUpWorkspace('agent');
    const other = agentCheckout('other', 'bob-agent');
    writeFileSync(pushStatusPathForRoot(other), JSON.stringify({ ts: new Date().toISOString(), ok: false, reason: 'remote refused', repoRoot: other }));
    const before = await pushHealth(tmp);
    renameSync(from, join(tmp, 'agent-renamed'));
    const after = await pushHealth(tmp);
    expect(before?.message).toContain('remote refused');
    expect(after?.status).toBe(before!.status);
    expect(after?.message).toContain('remote refused');
    expect(after?.message).toContain('gbrain bootstrap attach');
  });

  test('attach in the renamed folder turns the push after each turn back on and keeps what uninstall needs', async () => {
    const from = setUpWorkspace('agent');
    const record = { brain_created_by_bootstrap: true, created_paths: [join(tmp, 'corpus')], registrations: [{ host: 'claude-code' as const, scope: 'user' }] };
    writeReceipt(home, { ...readReceipt(home)!, ...record });
    const to = join(tmp, 'agent-renamed');
    renameSync(from, to);
    expect((await hook('stop', to)).pushed).toEqual([]);
    const attached = attachWorkspace(to, { gbrainHomeDir: home });
    expect(attached.receipt).toMatchObject({ workspace_dir: to, created_at: '2026-01-01T00:00:00.000Z', ...record });
    expect(attached.movedFrom).toBe(from);
    expect(attached.steps[0]!.description).toContain('sources set-path');
    expect(attached.steps[0]!.description).toContain('if it was never registered: gbrain sources add');
    expect((await hook('stop', to)).pushed).toEqual([to]);
    expect((await hook('session-start', to)).out).not.toContain('gbrain bootstrap attach');
    expect((await pushHealth(to))?.message ?? '').not.toContain('gbrain bootstrap attach');
  });

  test('a folder that names the same agent but another repository is not the moved workspace', async () => {
    const from = setUpWorkspace('agent');
    writeReceipt(home, { ...readReceipt(home)!, brain_created_by_bootstrap: true, created_paths: [join(tmp, 'corpus')] });
    renameSync(from, join(tmp, 'agent-renamed'));
    const lookalike = agentCheckout('lookalike');
    execFileSync('git', ['-C', lookalike, 'remote', 'set-url', 'origin', 'https://github.com/team-example/shared-notes']);
    expect((await hook('session-start', lookalike)).out).not.toContain('gbrain bootstrap attach');
    const doctor = await pushHealth(lookalike);
    expect(doctor?.status).toBe('warn');
    expect(doctor?.message).not.toContain(lookalike);
    const attached = attachWorkspace(lookalike, { gbrainHomeDir: home });
    expect(attached.movedFrom).toBeUndefined();
    expect(attached.receipt).toMatchObject({ brain_created_by_bootstrap: false, created_paths: [], registrations: [] });
  });

  test('without its Git remote the moved workspace cannot be attached, and the warning stays and says why', async () => {
    const from = setUpWorkspace('agent');
    const to = join(tmp, 'agent-renamed');
    renameSync(from, to);
    rmSync(join(to, '.git'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: tmp }); // the repository around it is not its own
    execFileSync('git', ['-C', tmp, 'remote', 'add', 'origin', REPO_URL]);
    const before = readReceipt(home);
    expect((await hook('session-start', to)).out).toContain('has no Git remote');
    expect(() => attachWorkspace(to, { gbrainHomeDir: home })).toThrow('git remote add origin');
    expect(readReceipt(home)).toEqual(before);
    expect((await pushHealth(to))?.status).toBe('warn');
  });

  test('doctor warns when the recorded folder is still there but empty', async () => {
    const from = setUpWorkspace('agent');
    renameSync(from, join(tmp, 'agent-renamed'));
    mkdirSync(from);
    const doctor = await pushHealth(tmp);
    expect(doctor?.status).toBe('warn');
    expect(doctor?.message).toContain('gbrain bootstrap attach');
  });

  test('the session start finds the workspace through a link and above a folder with a manifest of its own', async () => {
    const from = setUpWorkspace('agent');
    const to = join(tmp, 'agent-renamed');
    renameSync(from, to);
    mkdirSync(join(to, 'templates', 'new-agent'), { recursive: true });
    writeFileSync(join(to, 'templates', 'new-agent', 'agent.json'), JSON.stringify({ format_version: 1, initialized: false }));
    symlinkSync(join(to, 'templates'), join(tmp, 'link'));
    expect((await hook('session-start', join(tmp, 'link'))).out).toContain(`gbrain bootstrap attach\` in ${to}`);
    expect((await hook('session-start', join(to, 'templates', 'new-agent'))).out).toContain(`gbrain bootstrap attach\` in ${to}`);
  });

  test('the warning stays when the records of managed folders cannot be read', async () => {
    const from = setUpWorkspace('agent');
    const to = join(tmp, 'agent-renamed');
    renameSync(from, to);
    mkdirSync(join(home, 'persistence'), { recursive: true });
    writeFileSync(join(home, 'persistence', 'managed-roots'), 'not a folder');
    const doctor = await pushHealth(to);
    expect(doctor?.status).toBe('warn');
    expect(doctor?.message).toContain('gbrain bootstrap attach');
    expect(doctor?.message).not.toContain('pushes then start again');
  });

  test('control: a second clone attached while the first is still there takes over none of its record', () => {
    const from = setUpWorkspace('agent');
    writeReceipt(home, { ...readReceipt(home)!, brain_created_by_bootstrap: true, created_paths: [join(tmp, 'corpus')] });
    const attached = attachWorkspace(agentCheckout('second-clone'), { gbrainHomeDir: home });
    expect(attached.receipt).toMatchObject({ brain_created_by_bootstrap: false, created_paths: [], registrations: [] });
    expect(attached.movedFrom).toBeUndefined();
    expect(existsSync(from)).toBe(true);
  });

  test('control: no notice where the workspace is still there, in another agent\'s checkout, or for a workspace that was never pushed', async () => {
    const ws = setUpWorkspace('agent');
    const other = agentCheckout('other', 'bob-agent');
    expect((await hook('session-start', other)).out).not.toContain('gbrain bootstrap attach');
    expect((await pushHealth(ws))?.status).toBe('ok');
    expect((await pushHealth(tmp))?.status).toBe('ok');
    const to = join(tmp, 'agent-renamed');
    renameSync(ws, to);
    expect((await hook('session-start', other)).out).not.toContain('gbrain bootstrap attach');
    const { repo_url: _, ...unpushed } = readReceipt(home)!;
    writeReceipt(home, unpushed);
    expect((await hook('session-start', to)).out).not.toContain('gbrain bootstrap attach');
    expect((await pushHealth(to))?.status).toBe('ok');
  });
});
