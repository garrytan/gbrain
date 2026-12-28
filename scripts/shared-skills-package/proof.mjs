import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const pin = 'dc6d6dab2a7ccd97541ad1d6acbb9e7fb59795b5';
const version = '0.60.843.0';
const sources = ['project-a', 'project-b'];
const operations = ['get_skill', 'list_skills'];
let stage = 'prerequisites';

function run(command, args, options = {}) {
  const child = spawnSync(command, args, { timeout: 90_000, encoding: 'utf8', ...options });
  if (child.status !== 0) {
    const code = child.stdout?.match(/"code"\s*:\s*"([a-z_]+)"/)?.[1];
    throw new Error(`${stage} failed${code ? ` (${code})` : ''}`);
  }
  return child.stdout;
}

function isolated() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.versions.node, '24.22.3');
  assert.equal(process.argv[2], '--install');
  const bun = run('which', ['bun']).trim();
  const root = mkdtempSync(join(tmpdir(), 'shared-skills-'));
  try {
    const install = join(root, 'install');
    const home = join(root, 'owner');
    mkdirSync(install);
    mkdirSync(home);
    const path = `${dirname(bun)}:/usr/local/bin:/usr/bin:/bin`;
    const clean = { HOME: install, PATH: path, TMPDIR: install, BUN_INSTALL: join(install, '.bun'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
    stage = 'public package install';
    assert.equal(run(bun, ['--version'], { cwd: install, env: clean }).trim(), '1.4.4');
    run(bun, ['install', '-g', `github:garrytan/gbrain#${pin}`], { cwd: install, env: clean, timeout: 180_000 });
    const cli = join(clean.BUN_INSTALL, 'bin', 'gbrain');
    stage = 'isolated package check';
    const env = {
      HOME: home, GBRAIN_HOME: home, TMPDIR: home, PATH: path,
      GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_UPDATE_CHECK: '0', GBRAIN_SWEEP: '0',
    };
    const result = spawnSync('unshare', ['-Urnpf', '--mount-proc', '--kill-child', 'sh', '-ec',
      'ip link set lo up; exec "$@"', 'fixture', process.execPath, import.meta.filename, '--owner', cli],
      { env, cwd: home, stdio: 'inherit', timeout: 600_000, killSignal: 'SIGKILL' });
    assert.equal(result.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    assert(!existsSync(root));
  }
  console.log('Isolated package proof passed; temporary install and fixture removed');
}

export function fixture(source_id, marker = randomBytes(16).toString('hex')) {
  const name = 'invoice-exception';
  const description = 'Review invoice exceptions for duplicate freight charges before payment.';
  const triggers = ['invoice exception', 'duplicate freight charges'];
  const content = ['---', `name: ${name}`, `description: ${description}`, 'triggers:', ...triggers.map(t => `  - ${t}`),
    'tools: []', '---', '', 'Compare the freight rows by shipment number. Flag duplicate charges and report the disputed total.',
    '', `Sample: ${source_id} ${marker}`, ''].join('\n');
  const path = `skills/${name}/SKILL.md`;
  return { name, description, triggers, path, content, size: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex') };
}

function review(status, roots, brain) {
  assert.deepEqual(readdirSync('/proc').filter(key => /^\d+$/.test(key)), ['1']);
  assert.equal(status.brain_id, brain);
  assert.equal(status.mode, 'managed');
  assert.equal(status.admin_lock.locked, false);
  assert.match(status.admin_state, /^[0-9a-f]{64}$/);
  for (const key of ['queue', 'effects', 'blockers', 'blocking_effects', 'worktree_refreshes', 'topology_requests']) {
    assert.deepEqual(status[key], []);
  }
  assert.equal(status.worktrees.length, roots.size);
  assert.equal(status.bindings.length, roots.size);
  assert.equal(new Set(status.bindings.map(b => b.worktree_id)).size, roots.size);
  for (const [source, root] of roots) {
    const b = status.bindings.find(row => row.source_id === source);
    assert.equal(b.source_incarnation, root.source_incarnation);
    assert.equal(b.local_path, realpathSync(root.path));
    assert.equal(b.relative_path, '');
    assert.equal(b.state, 'active');
    assert(b.owner_host_id && b.owner_host_id === status.local_host_id);
    const w = status.worktrees.find(row => row.id === b.worktree_id);
    assert.equal(w.owner_host_id, b.owner_host_id);
    assert.equal(w.owner_epoch, b.owner_epoch);
    assert.equal(w.state, 'active');
    assert.equal(w.owner_live, false);
    for (const field of ['queued', 'running', 'recovering', 'recovering_effects']) assert.equal(w[field], 0);
  }
  return status.admin_state;
}

function provision(json) {
  stage = 'fresh PGLite';
  const { content } = json('init', '--pglite', '--no-embedding', '--non-interactive', '--json');
  const brain = content.brain_id;
  assert.equal(content.owned_root, true);
  assert.equal(content.root, join(process.cwd(), '.gbrain', 'content', brain, 'default'));
  const roots = new Map([['default', { path: content.root, source_incarnation: content.source_incarnation }]]);
  for (const source of sources) {
    stage = `register ${source}`;
    const path = join(process.cwd(), source);
    mkdirSync(path);
    const added = json('sources', 'add', source, '--path', path, '--force', '--no-federated', '--json');
    assert.equal(added.state, 'committed');
    assert.equal(added.config.federated, false);
    roots.set(source, { path, source_incarnation: added.source_incarnation });
  }
  stage = 'shared writer preflight';
  const status = () => json('sources', 'writer', 'status', '--json');
  const state = review(status(), roots, brain);
  const activate = ['sources', 'writer', 'activate', '--shared-skills', '--confirm-quiesced', '--json'];
  const preview = json(...activate, '--dry-run');
  assert.deepEqual(preview, { activated: false, protocol_version: 2, filesystem_sources: 3, dry_run: true, action: 'writer_activate' });
  assert.equal(review(status(), roots, brain), state);
  stage = 'state-bound shared writer activation';
  const active = json(...activate, '--admin-intent', 'writer_activate', '--expected-state', state);
  assert.deepEqual(active, { activated: true, protocol_version: 2, filesystem_sources: 3 });
  const after = status();
  review(after, roots, brain);
  assert.equal(after.shared_skills.writer_protocol_floor, 2);
  assert.equal(after.shared_skills.skill_bundles_enabled, true);
  console.log('Verified shared writer protocol 2 on all three owned roots');
  return sources.map(source_id => {
    stage = `policy ${source_id}`;
    const p = json('call', '--source', source_id, 'get_skill_policy', JSON.stringify({ source_id }));
    assert.equal(p.source_incarnation, roots.get(source_id).source_incarnation);
    assert(p.publication_enabled && p.policy.enabled);
    assert.deepEqual(p.policy.classes, ['prose']);
    assert.deepEqual(p.policy.audiences, ['readers']);
    assert.deepEqual(p.policy.requirements, []);
    stage = `publish ${source_id}`;
    const { content, name, path, ...expected } = fixture(source_id);
    const key = { source_id, source_incarnation: p.source_incarnation, pack_id: 'project-procedures', name };
    const published = json('call', '--source', source_id, 'put_skill', JSON.stringify({
      ...key, request_id: randomUUID(), expected_revision: null, files: [{ path, content, file_class: 'prose', depends_on: [] }],
    }));
    assert.equal(published.state, 'committed');
    assert.match(published.revision, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    for (const [field, value] of Object.entries(key)) assert.equal(published[field], value);
    const catalog = json('call', '--source', source_id, 'list_skills', JSON.stringify({ schema_version: 2, source_id }));
    assert.equal(catalog.skills.length, 1);
    const { qualified_id, revision } = catalog.skills[0];
    assert.equal(revision, published.revision);
    assert(qualified_id && catalog.brain_id === brain);
    console.log(`${source_id}: committed, ${expected.size} bytes, SHA-256 ${expected.sha256}`);
    return { ...expected, path, identity: { ...key, brain_id: brain, policy_epoch: p.policy_epoch, qualified_id, revision } };
  });
}

function restrict(json, name, source, ops) {
  stage = `restrict ${name}`;
  const args = ['auth', 'rescope', '--token', name, '--json'];
  const changed = json(...args, '--operations', ops.join(','));
  assert.equal(changed.written, true);
  const grant = json(...args);
  assert.equal(grant.written, false);
  assert.deepEqual(grant.after.sources, [source]);
  assert.deepEqual(grant.reads.after, [source]);
  assert(!grant.after.readShared);
  assert.deepEqual(grant.after.operations.sort(), ops);
  assert.deepEqual(grant.drift, []);
}

async function serve(cli, action) {
  stage = 'loopback startup';
  const host = '127.0.0.1';
  const socket = createServer();
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, host, ok));
  const { port } = socket.address();
  await new Promise(ok => socket.close(ok));
  const server = spawn(cli, ['serve', '--http', '--surface', 'full', '--bind', host, '--port', String(port)], { stdio: 'ignore' });
  const ended = new Promise(ok => server.once('exit', ok));
  try {
    const until = performance.now() + 60_000;
    const address = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
    while (!readFileSync('/proc/net/tcp', 'utf8').includes(address)) {
      assert(server.exitCode === null && performance.now() < until);
      await delay(100);
    }
    action(`http://${host}:${port}/mcp`);
  } finally {
    server.kill('SIGTERM');
    const timer = setTimeout(() => server.kill('SIGKILL'), 15_000);
    await ended;
    clearTimeout(timer);
    assert.notEqual(server.signalCode, 'SIGKILL');
  }
}

async function owner(cli) {
  process.umask(0o077);
  assert.equal(process.pid, 1);
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  assert.deepEqual(readdirSync(process.cwd()), []);
  assert.equal(process.env.HOME, process.cwd());
  assert.equal(process.env.GBRAIN_HOME, process.cwd());
  assert.equal(run('bun', ['--version']).trim(), '1.4.4');
  const global = resolve(dirname(cli), '../install/global');
  assert.equal(realpathSync(cli), join(global, 'node_modules/gbrain/src/cli.ts'));
  assert.equal(JSON.parse(readFileSync(join(global, 'package.json'))).dependencies.gbrain, `github:garrytan/gbrain#${pin}`);
  assert(readFileSync(join(global, 'bun.lock'), 'utf8').includes(`github:garrytan/gbrain#${pin}`));
  assert.equal(run(cli, ['--version']).trim(), `gbrain ${version}`);
  console.log(`Verified gbrain ${version} at ${pin}`);
  const json = (...args) => JSON.parse(run(cli, args));
  const pins = provision(json);
  assert.notEqual(pins[0].sha256, pins[1].sha256);
  const readers = sources.map((source, i) => {
    const name = `fixture-${i}`;
    stage = `reader ${source}`;
    const minted = run(cli, ['auth', 'create', name, '--scopes', 'read', '--sources', source, '--read-shared', 'off']);
    const tokens = minted.match(/gbrain_[a-f0-9]{64}/g);
    if (tokens?.length !== 1) throw new Error(stage);
    restrict(json, name, source, operations);
    return { name, source, token: tokens[0] };
  });
  const list = json('auth', 'list', '--json');
  for (const { name } of readers) {
    const row = list.find(r => r.name === name);
    assert.equal(row.status, 'active');
    assert.equal(row.scopes, 'read');
  }
  const cwd = join(process.cwd(), 'readers');
  mkdirSync(cwd);
  const check = (url, limited) => {
    let failed = false;
    for (const [i, { token, source }] of readers.entries()) {
      stage = `${source} ${limited ? 'list only' : 'list/get'}`;
      const child = spawnSync(process.execPath, ['--permission', join(import.meta.dirname, 'reader.mjs')], {
        cwd, env: {}, timeout: 30_000, encoding: 'utf8', killSignal: 'SIGKILL',
        input: JSON.stringify({ token, url, limited, own: pins[i], foreign: pins[1 - i].identity }),
      });
      if (child.status !== 0 || !/^ok (why-fix-next|why)\n$/.test(child.stdout)) {
        const failure = child.stderr?.match(/^FAIL ([a-z0-9 ._-]{1,100})$/m);
        console.error(`${stage}: ${failure?.[1] ?? 'reader failed'}`);
        failed = true;
        continue;
      }
      console.log(`${stage} passed (${child.stdout.trim()})`);
    }
    assert(!failed);
  };
  await serve(cli, url => check(url, false));
  for (const { name, source } of readers) restrict(json, name, source, ['list_skills']);
  await serve(cli, url => check(url, true));
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--owner') await owner(process.argv[3]);
    else isolated();
  } catch (error) {
    const line = error.stack?.match(/proof\.mjs:(\d+):/)?.[1];
    console.error(`Failed: ${stage} at proof.mjs:${line}${error.message.startsWith(stage) ? ` (${error.message})` : ''}`);
    process.exitCode = 1;
  }
}
