/**
 * Offline control-matrix tests for the L3 monotonic release-pointer guard
 * (.github/workflows/release.yml + scripts/release-pointer-guard.ts).
 *
 * Strictly offline & isolated:
 * - Zero real GitHub API calls (GH_TOKEN/GITHUB_TOKEN unset on API steps; fake recording gh stub on PATH).
 * - Zero remote git mutations (inert recording git stub blocks fetch/pull/clone/remote and records push intents).
 * - Fresh private mkdtempSync paths only (replaces /tmp/template-tree and /tmp/plugin-dist in memory before bash replay;
 *   never touches fixed shared /tmp paths).
 * - Synthetic repo names, 40-hex SHAs, and versions C=0.60.900.0 < A=0.60.901.0 < B=0.60.902.0 < D=0.60.903.0.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { load } from 'js-yaml';
import { fetchAlphaRelease } from '../../src/core/binary-self-update.ts';

const ROOT = resolve(import.meta.dir, '../..');
const WORKFLOW_PATH = join(ROOT, '.github/workflows/release.yml');
const WORKFLOW_RAW = readFileSync(WORKFLOW_PATH, 'utf8');

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
}

interface WorkflowDoc {
  jobs: Record<string, {
    needs?: string | string[];
    if?: string;
    steps: WorkflowStep[];
  }>;
}

const WF = load(WORKFLOW_RAW) as WorkflowDoc;

const SYNTH_REPO = 'synthetic-org/gbrain-synthetic';
const SYNTH_TEMPLATE_REPO = 'synthetic-org/gbrain-agent-template-synthetic';
const SHA_C = 'c'.repeat(40); // v0.60.900.0 (current stable)
const SHA_A = 'a'.repeat(40); // v0.60.901.0 (older incomplete or never-published release)
const SHA_B = 'b'.repeat(40); // v0.60.902.0 (newer published release; current moving pointers)
const SHA_D = 'd'.repeat(40); // v0.60.903.0 (forward promotion control)
const SHA_E = 'e'.repeat(40); // post-B commit still at 0.60.902.0 (workflow_dispatch control)
const TAG_OBJ_STABLE = '9'.repeat(40); // annotated tag object SHA pointing at stable commit

const VER_C = '0.60.900.0';
const VER_A = '0.60.901.0';
const VER_B = '0.60.902.0';
const VER_D = '0.60.903.0';

const EXPECTED_ASSETS = [
  'gbrain-darwin-arm64',
  'gbrain-darwin-arm64.tar.xz',
  'gbrain-engine-darwin-arm64.zst',
  'gbrain-engine-darwin-x64.zst',
  'gbrain-engine-linux-arm64.zst',
  'gbrain-engine-linux-x64.zst',
  'gbrain-linux-x64',
  'gbrain-linux-x64.tar.xz',
  'gbrain-skill-resolver.mjs',
  'gbrain-skill-resolver.mjs.sha256',
];

const REAL_GIT = existsSync('/usr/bin/git') ? '/usr/bin/git' : execFileSync('which', ['git'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/usr/local/bin' } }).trim();

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function buildCompleteReleaseFixture(tag: string, fixtureDir: string) {
  const dir = join(fixtureDir, tag);
  mkdirSync(dir, { recursive: true });
  const assets: Array<{ name: string; digest: string; size: number }> = [];
  const sumLines: string[] = [];
  for (const name of EXPECTED_ASSETS) {
    const content = Buffer.from('synthetic-asset:' + tag + ':' + name + '\n');
    const hex = sha256Hex(content);
    assets.push({ name, digest: 'sha256:' + hex, size: content.length });
    sumLines.push(hex + '  ' + name);
  }
  const sumsBuf = Buffer.from(sumLines.join('\n') + '\n');
  const sumsHex = sha256Hex(sumsBuf);
  writeFileSync(join(dir, 'SHA256SUMS'), sumsBuf);
  assets.push({ name: 'SHA256SUMS', digest: 'sha256:' + sumsHex, size: sumsBuf.length });
  return { assets, sumsDir: dir };
}

function buildIncompleteReleaseFixture(tag: string) {
  const present = EXPECTED_ASSETS.filter(n => n !== 'gbrain-linux-x64.tar.xz');
  return {
    assets: present.map(name => {
      const content = Buffer.from('synthetic-partial:' + tag + ':' + name + '\n');
      return { name, digest: 'sha256:' + sha256Hex(content), size: content.length };
    }),
  };
}

interface RefSlot {
  sha: string;
  version: string;
  annotated?: boolean;
}

interface FakeState {
  releases: Record<string, { assets: Array<{ name: string; digest: string; size: number }>; sumsDir?: string }>;
  workflowRuns: Record<string, Record<string, Array<Record<string, unknown>>>>;
  macosRuns: Array<Record<string, unknown>>;
  commits: Record<string, { firstParent: string | null; version: string }>;
  apiErrors?: Record<string, { status: number; message: string }>;
  midFlightMutate?: {
    'latest-stable'?: RefSlot;
    'template-repo:main'?: { version: string; commitMessage: string; rawOid: string };
    'codex-plugin'?: { version: string; commitMessage: string; rawOid: string };
  };
  remoteRefs: {
    stable: RefSlot | null;
    latestStable: RefSlot | null;
    templateMain: { version: string; commitMessage: string; rawOid?: string } | null;
    codexPlugin: { version: string; commitMessage: string; rawOid?: string } | null;
  };
}

function buildGhStub(): string {
  return [
    "import { appendFileSync, copyFileSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const argv = process.argv.slice(2);",
    "const state = JSON.parse(readFileSync(process.env.L3_STATE_FILE!, 'utf8'));",
    "appendFileSync(process.env.L3_GH_LOG!, JSON.stringify({ cmd: 'gh', argv }) + '\\n');",
    "const fail = (msg: string, code = 1): never => { process.stderr.write(msg + '\\n'); process.exit(code); };",
    "if (argv[0] === 'release' && argv[1] === 'view') {",
    "  const tag = argv[2]!;",
    "  const rel = state.releases[tag];",
    "  if (!rel) fail('release not found: ' + tag, 1);",
    "  process.stdout.write(JSON.stringify({ assets: rel.assets }) + '\\n');",
    "  process.exit(0);",
    "}",
    "if (argv[0] === 'release' && argv[1] === 'download') {",
    "  const tag = argv[2]!;",
    "  const dirIdx = argv.indexOf('--dir');",
    "  const patIdx = argv.indexOf('--pattern');",
    "  const outDir = dirIdx >= 0 ? argv[dirIdx + 1]! : '.';",
    "  const pattern = patIdx >= 0 ? argv[patIdx + 1]! : '';",
    "  const rel = state.releases[tag];",
    "  if (!rel || !rel.sumsDir || pattern !== 'SHA256SUMS') fail('download unavailable: ' + tag + ' ' + pattern, 1);",
    "  copyFileSync(join(rel.sumsDir, 'SHA256SUMS'), join(outDir, 'SHA256SUMS'));",
    "  process.exit(0);",
    "}",
    "if (argv[0] === 'api') {",
    "  const xIdx = argv.indexOf('-X');",
    "  const method = xIdx >= 0 ? argv[xIdx + 1] : 'GET';",
    "  const endpoint = xIdx >= 0 ? argv[xIdx + 2]! : argv[1]!;",
    "  if (method !== 'GET') fail('unexpected non-GET fake API call: ' + method + ' ' + endpoint, 99);",
    "  for (const [pattern, err] of Object.entries(state.apiErrors ?? {}) as Array<[string, { status: number; message: string }]>) {",
    "    if (endpoint.includes(pattern)) fail('gh: ' + err.message + ' (HTTP ' + err.status + ')', 1);",
    "  }",
    "  const refMatch = /^repos\\/[^/]+\\/[^/]+\\/git\\/ref\\/tags\\/([^/?]+)$/.exec(endpoint);",
    "  if (refMatch) {",
    "    const tagName = refMatch[1]!;",
    "    const slot = tagName === 'latest-stable' ? state.remoteRefs.latestStable : tagName === 'stable' ? state.remoteRefs.stable : null;",
    "    if (!slot) fail('gh: Not Found (HTTP 404)', 1);",
    "    const obj = slot.annotated ? { type: 'tag', sha: '" + TAG_OBJ_STABLE + "' } : { type: 'commit', sha: slot.sha };",
    "    process.stdout.write(JSON.stringify({ ref: 'refs/tags/' + tagName, object: obj }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  const headRefMatch = /^repos\\/([^/]+\\/[^/]+)\\/git\\/ref\\/heads\\/([^/?]+)$/.exec(endpoint);",
    "  if (headRefMatch) {",
    "    const repoName = headRefMatch[1]!;",
    "    const branchName = headRefMatch[2]!;",
    "    const isTpl = repoName === '" + SYNTH_TEMPLATE_REPO + "' && branchName === 'main';",
    "    const isPlg = repoName === '" + SYNTH_REPO + "' && branchName === 'codex-plugin';",
    "    const slot = isTpl ? state.remoteRefs.templateMain : isPlg ? state.remoteRefs.codexPlugin : null;",
    "    if (!slot) fail('gh: Not Found (HTTP 404)', 1);",
    "    const sha = slot.rawOid ?? (isTpl ? '7777777777777777777777777777777777777777' : '8888888888888888888888888888888888888888');",
    "    process.stdout.write(JSON.stringify({ ref: 'refs/heads/' + branchName, object: { type: 'commit', sha } }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  const gitCommitMatch = /^repos\\/([^/]+\\/[^/]+)\\/git\\/commits\\/([0-9a-f]{40})$/.exec(endpoint);",
    "  if (gitCommitMatch) {",
    "    const repoName = gitCommitMatch[1]!;",
    "    const sha = gitCommitMatch[2]!;",
    "    if (repoName === '" + SYNTH_TEMPLATE_REPO + "' && state.remoteRefs.templateMain && sha === (state.remoteRefs.templateMain.rawOid ?? '7777777777777777777777777777777777777777')) {",
    "      process.stdout.write(JSON.stringify({ sha, message: state.remoteRefs.templateMain.commitMessage }) + '\\n');",
    "      process.exit(0);",
    "    }",
    "    if (repoName === '" + SYNTH_REPO + "' && state.remoteRefs.codexPlugin && sha === (state.remoteRefs.codexPlugin.rawOid ?? '8888888888888888888888888888888888888888')) {",
    "      process.stdout.write(JSON.stringify({ sha, message: state.remoteRefs.codexPlugin.commitMessage }) + '\\n');",
    "      process.exit(0);",
    "    }",
    "    fail('gh: Not Found (HTTP 404)', 1);",
    "  }",
    "  const tagObjMatch = /^repos\\/[^/]+\\/[^/]+\\/git\\/tags\\/([0-9a-f]{40})$/.exec(endpoint);",
    "  if (tagObjMatch) {",
    "    const sha = tagObjMatch[1]!;",
    "    if (sha === '" + TAG_OBJ_STABLE + "' && state.remoteRefs.stable) {",
    "      process.stdout.write(JSON.stringify({ sha, object: { type: 'commit', sha: state.remoteRefs.stable.sha } }) + '\\n');",
    "      process.exit(0);",
    "    }",
    "    fail('gh: Not Found (HTTP 404)', 1);",
    "  }",
    "  const runsMatch = /^repos\\/[^/]+\\/[^/]+\\/actions\\/workflows\\/([^/]+)\\/runs\\?(.+)$/.exec(endpoint);",
    "  if (runsMatch) {",
    "    const file = runsMatch[1]!;",
    "    const params = new URLSearchParams(runsMatch[2]!);",
    "    const sha = params.get('head_sha') ?? '';",
    "    const runs = (params.has('head_sha') ? state.workflowRuns[sha]?.[file] : file === 'macos-validation.yml' ? state.macosRuns : null) ?? [];",
    "    process.stdout.write(JSON.stringify({ workflow_runs: runs }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  const jobsMatch = /^repos\\/[^/]+\\/[^/]+\\/actions\\/runs\\/(\\d+)\\/attempts\\/(\\d+)\\/jobs/.exec(endpoint);",
    "  if (jobsMatch) {",
    "    process.stdout.write(JSON.stringify({ total_count: 3, jobs: ['full-suite', 'macOS 26 validation', 'macOS 26 typecheck'].map(name => ({ name, conclusion: 'success' })) }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  const treeMatch = /^repos\\/[^/]+\\/[^/]+\\/git\\/trees\\/([0-9a-f]{40})\\?recursive=1$/.exec(endpoint);",
    "  if (treeMatch) {",
    "    process.stdout.write(JSON.stringify({ truncated: false, tree: [{ path: 'src/cli.ts', type: 'blob', mode: '100644', sha: treeMatch[1] }] }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  const commitMatch = /^repos\\/[^/]+\\/[^/]+\\/commits\\/([0-9a-f]{40})$/.exec(endpoint);",
    "  if (commitMatch) {",
    "    const c = state.commits[commitMatch[1]!];",
    "    if (!c) fail('gh: Not Found (HTTP 404)', 1);",
    "    process.stdout.write(JSON.stringify({ sha: commitMatch[1], parents: c.firstParent ? [{ sha: c.firstParent }] : [] }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  const destFileMatch = /^repos\\/([^/]+\\/[^/]+)\\/contents\\/(\\.codex-plugin\\/plugin\\.json|README\\.md)\\?ref=([0-9a-f]{40})$/.exec(endpoint);",
    "  if (destFileMatch) {",
    "    const repoName = destFileMatch[1]!;",
    "    const filePath = destFileMatch[2]!;",
    "    const sha = destFileMatch[3]!;",
    "    if (repoName === '" + SYNTH_TEMPLATE_REPO + "' && filePath === 'README.md' && state.remoteRefs.templateMain && sha === (state.remoteRefs.templateMain.rawOid ?? '7777777777777777777777777777777777777777')) {",
    "      const body = '# template\\n<!-- gbrain-template-stamp: ' + state.remoteRefs.templateMain.version + ' -->\\n';",
    "      process.stdout.write(JSON.stringify({ encoding: 'base64', content: Buffer.from(body).toString('base64') }) + '\\n');",
    "      process.exit(0);",
    "    }",
    "    if (repoName === '" + SYNTH_REPO + "' && filePath === '.codex-plugin/plugin.json' && state.remoteRefs.codexPlugin && sha === (state.remoteRefs.codexPlugin.rawOid ?? '8888888888888888888888888888888888888888')) {",
    "      const body = JSON.stringify({ version: state.remoteRefs.codexPlugin.version }) + '\\n';",
    "      process.stdout.write(JSON.stringify({ encoding: 'base64', content: Buffer.from(body).toString('base64') }) + '\\n');",
    "      process.exit(0);",
    "    }",
    "    fail('gh: Not Found (HTTP 404)', 1);",
    "  }",
    "  const contentsMatch = /^repos\\/[^/]+\\/[^/]+\\/contents\\/VERSION\\?ref=([0-9a-f]{40})$/.exec(endpoint);",
    "  if (contentsMatch) {",
    "    const c = state.commits[contentsMatch[1]!];",
    "    if (!c) fail('gh: Not Found (HTTP 404)', 1);",
    "    process.stdout.write(JSON.stringify({ encoding: 'base64', content: Buffer.from(c.version + '\\n').toString('base64') }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  fail('unexpected gh api endpoint: ' + endpoint, 98);",
    "}",
    "fail('unexpected gh invocation: ' + argv.join(' '), 97);",
  ].join('\n');
}

function buildGitStub(): string {
  return [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    "const rawArgv = process.argv.slice(2);",
    "const realGit = process.env.L3_REAL_GIT!;",
    "const statePath = process.env.L3_STATE_FILE!;",
    "const logPath = process.env.L3_GIT_LOG!;",
    "let idx = 0;",
    "while (idx < rawArgv.length) {",
    "  if ((rawArgv[idx] === '-c' || rawArgv[idx] === '-C') && idx + 1 < rawArgv.length) { idx += 2; continue; }",
    "  break;",
    "}",
    "const subcmd = rawArgv[idx] ?? '';",
    "const subArgs = rawArgv.slice(idx + 1);",
    "const REMOTE_BLOCKED = new Set(['fetch', 'pull', 'clone', 'remote']);",
    "if (REMOTE_BLOCKED.has(subcmd)) {",
    "  appendFileSync(logPath, JSON.stringify({ cmd: 'git', subcmd, argv: rawArgv, blocked: true }) + '\\n');",
    "  process.stderr.write('inert git stub blocked remote command: ' + subcmd + '\\n');",
    "  process.exit(98);",
    "}",
    "if (subcmd === 'ls-remote') {",
    "  const state = JSON.parse(readFileSync(statePath, 'utf8'));",
    "  appendFileSync(logPath, JSON.stringify({ cmd: 'git', subcmd, argv: rawArgv, cwd: process.cwd() }) + '\\n');",
    "  const exitCodeFlag = subArgs.includes('--exit-code');",
    "  const positional = subArgs.filter(a => !a.startsWith('-'));",
    "  const refs = positional.slice(1);",
    "  let matched = false;",
    "  for (const ref of refs) {",
    "    if ((ref === 'refs/tags/stable^{}' || ref === 'refs/tags/stable') && state.remoteRefs.stable) {",
    "      if (ref === 'refs/tags/stable^{}' && state.remoteRefs.stable.annotated) {",
    "        process.stdout.write(state.remoteRefs.stable.sha + '\\trefs/tags/stable^{}\\n');",
    "        matched = true;",
    "      } else if (ref === 'refs/tags/stable') {",
    "        process.stdout.write((state.remoteRefs.stable.annotated ? '" + TAG_OBJ_STABLE + "' : state.remoteRefs.stable.sha) + '\\trefs/tags/stable\\n');",
    "        matched = true;",
    "      }",
    "    }",
    "    if ((ref === 'refs/tags/latest-stable^{}' || ref === 'refs/tags/latest-stable') && state.remoteRefs.latestStable) {",
    "      if (ref === 'refs/tags/latest-stable^{}' && state.remoteRefs.latestStable.annotated) {",
    "        process.stdout.write(state.remoteRefs.latestStable.sha + '\\trefs/tags/latest-stable^{}\\n');",
    "        matched = true;",
    "      } else if (ref === 'refs/tags/latest-stable') {",
    "        process.stdout.write(state.remoteRefs.latestStable.sha + '\\trefs/tags/latest-stable\\n');",
    "        matched = true;",
    "      }",
    "    }",
    "  }",
    "  if (!matched && exitCodeFlag) process.exit(2);",
    "  process.exit(0);",
    "}",
    "if (subcmd === 'push') {",
    "  const state = JSON.parse(readFileSync(statePath, 'utf8'));",
    "  let commitMessage: string | null = null;",
    "  const logRes = spawnSync(realGit, ['log', '-1', '--pretty=%s'], {",
    "    cwd: process.cwd(), encoding: 'utf8',",
    "    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },",
    "  });",
    "  if (logRes.status === 0) commitMessage = logRes.stdout.trim() || null;",
    "  const unconditionalForce = subArgs.includes('--force') || subArgs.includes('-f') || subArgs.some(a => !a.startsWith('-') && a.startsWith('+'));",
    "  const leaseFlag = subArgs.find(a => a.startsWith('--force-with-lease='));",
    "  const nonFlags = subArgs.filter(a => !a.startsWith('-'));",
    "  const target = nonFlags[0] ?? '';",
    "  const refspec = nonFlags[1] ?? '';",
    "  let marker: 'latest-stable' | 'template-repo:main' | 'codex-plugin' | 'stable' | 'unknown' = 'unknown';",
    "  let expectedLeaseRef = '';",
    "  if (refspec.includes('refs/tags/latest-stable')) {",
    "    marker = 'latest-stable';",
    "    expectedLeaseRef = 'refs/tags/latest-stable';",
    "  } else if (target.includes('" + SYNTH_TEMPLATE_REPO + "') && refspec === 'HEAD:main') {",
    "    marker = 'template-repo:main';",
    "    expectedLeaseRef = 'refs/heads/main';",
    "  } else if (refspec === 'codex-plugin') {",
    "    marker = 'codex-plugin';",
    "    expectedLeaseRef = 'refs/heads/codex-plugin';",
    "  } else if (refspec.includes('refs/tags/stable')) {",
    "    marker = 'stable';",
    "  }",
    "  if (expectedLeaseRef) {",
    "    if (unconditionalForce || !leaseFlag) {",
    "      appendFileSync(logPath, JSON.stringify({ cmd: 'git', subcmd, marker, rejected: true, reason: 'unconditional-force-forbidden', argv: rawArgv }) + '\\n');",
    "      process.stderr.write('unconditional force push forbidden for ' + marker + '\\n');",
    "      process.exit(99);",
    "    }",
    "    const leaseSpec = leaseFlag.slice('--force-with-lease='.length);",
    "    const colon = leaseSpec.indexOf(':');",
    "    const leaseRef = colon >= 0 ? leaseSpec.slice(0, colon) : '';",
    "    const leaseOid = colon >= 0 ? leaseSpec.slice(colon + 1) : '';",
    "    if (colon < 0 || leaseRef !== expectedLeaseRef) {",
    "      appendFileSync(logPath, JSON.stringify({ cmd: 'git', subcmd, marker, rejected: true, reason: 'bad-lease-ref', leaseSpec, argv: rawArgv }) + '\\n');",
    "      process.stderr.write('bad --force-with-lease ref: ' + leaseSpec + '\\n');",
    "      process.exit(99);",
    "    }",
    "    if (state.midFlightMutate?.[marker]) {",
    "      if (marker === 'latest-stable') state.remoteRefs.latestStable = state.midFlightMutate[marker];",
    "      if (marker === 'template-repo:main') state.remoteRefs.templateMain = state.midFlightMutate[marker];",
    "      if (marker === 'codex-plugin') state.remoteRefs.codexPlugin = state.midFlightMutate[marker];",
    "      delete state.midFlightMutate[marker];",
    "      writeFileSync(statePath, JSON.stringify(state, null, 2));",
    "    }",
    "    let actualOid = '';",
    "    if (marker === 'latest-stable' && state.remoteRefs.latestStable) actualOid = state.remoteRefs.latestStable.annotated ? '" + TAG_OBJ_STABLE + "' : state.remoteRefs.latestStable.sha;",
    "    if (marker === 'template-repo:main' && state.remoteRefs.templateMain) actualOid = state.remoteRefs.templateMain.rawOid ?? '7777777777777777777777777777777777777777';",
    "    if (marker === 'codex-plugin' && state.remoteRefs.codexPlugin) actualOid = state.remoteRefs.codexPlugin.rawOid ?? '8888888888888888888888888888888888888888';",
    "    if (leaseOid !== actualOid) {",
    "      appendFileSync(logPath, JSON.stringify({ cmd: 'git', subcmd, marker, rejected: true, reason: 'stale info', leaseOid, actualOid, argv: rawArgv }) + '\\n');",
    "      process.stderr.write('! [rejected] ' + refspec + ' (stale info)\\n');",
    "      process.exit(1);",
    "    }",
    "  }",
    "  let before: string | null = null;",
    "  let after: string | null = null;",
    "  if (marker === 'latest-stable') {",
    "    const pushedSha = refspec.split(':')[0]!;",
    "    before = state.remoteRefs.latestStable?.version ?? null;",
    "    after = state.commits[pushedSha]?.version ?? null;",
    "    if (after) state.remoteRefs.latestStable = { sha: pushedSha, version: after, annotated: false };",
    "  } else if (marker === 'template-repo:main') {",
    "    before = state.remoteRefs.templateMain?.version ?? null;",
    "    const m = /gbrain v([0-9]+\\.[0-9]+\\.[0-9]+(?:\\.[0-9]+)?) template/.exec(commitMessage ?? '');",
    "    after = m?.[1] ?? null;",
    "    if (after) state.remoteRefs.templateMain = { version: after, commitMessage: commitMessage ?? '', rawOid: '7777777777777777777777777777777777777777' };",
    "  } else if (marker === 'codex-plugin') {",
    "    before = state.remoteRefs.codexPlugin?.version ?? null;",
    "    const m = /gbrain v([0-9]+\\.[0-9]+\\.[0-9]+(?:\\.[0-9]+)?) codex\\/claude plugin/.exec(commitMessage ?? '');",
    "    after = m?.[1] ?? null;",
    "    if (after) state.remoteRefs.codexPlugin = { version: after, commitMessage: commitMessage ?? '', rawOid: '8888888888888888888888888888888888888888' };",
    "  }",
    "  writeFileSync(statePath, JSON.stringify(state, null, 2));",
    "  appendFileSync(logPath, JSON.stringify({ cmd: 'git', subcmd, marker, forced: false, lease: leaseFlag ?? null, rejected: false, target, refspec, before, after, commitMessage, argv: rawArgv }) + '\\n');",
    "  process.exit(0);",
    "}",
    "const res = spawnSync(realGit, rawArgv, {",
    "  cwd: process.cwd(),",
    "  stdio: 'inherit',",
    "  env: { ...process.env, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },",
    "});",
    "process.exit(res.status ?? 1);",
  ].join('\n');
}

function writeStubs(binDir: string) {
  mkdirSync(binDir, { recursive: true });
  const bunPath = process.execPath;
  writeFileSync(join(binDir, 'gh'), '#!' + bunPath + '\n' + buildGhStub() + '\n', { mode: 0o755 });
  writeFileSync(join(binDir, 'git'), '#!' + bunPath + '\n' + buildGitStub() + '\n', { mode: 0o755 });
}

function parseGithubOutput(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function findStep(job: string, matcher: (s: WorkflowStep) => boolean): WorkflowStep | undefined {
  return WF.jobs[job]?.steps.find(matcher);
}

function requireStepRun(job: string, matcher: (s: WorkflowStep) => boolean): string {
  const step = findStep(job, matcher);
  if (!step?.run) throw new Error('Missing step in job ' + job);
  return step.run;
}

/** Rewrite hardcoded /tmp/template-tree and /tmp/plugin-dist in memory to fresh private temp dirs. */
function isolateStagingPaths(script: string, privateTemplateDir: string, privatePluginDir: string): string {
  const rewritten = script
    .replaceAll('/tmp/template-tree', privateTemplateDir)
    .replaceAll('/tmp/plugin-dist', privatePluginDir);
  if (rewritten.includes('/tmp/template-tree') || rewritten.includes('/tmp/plugin-dist')) {
    throw new Error('Failed to isolate fixed /tmp staging paths in memory');
  }
  return rewritten;
}

interface ScenarioConfig {
  id: string;
  event: 'push' | 'workflow_dispatch';
  sha: string;
  version: string;
  releaseState: 'missing' | 'incomplete' | 'complete';
  ciConclusion: 'success' | 'failure';
  /** The commit the macOS run tested; defaults to `sha`. */
  macosSha?: string;
  initialRefs?: Partial<FakeState['remoteRefs']>;
  apiErrors?: FakeState['apiErrors'];
  midFlightMutate?: FakeState['midFlightMutate'];
  failedJobsOnly?: boolean;
}

function runOfflineScenario(cfg: ScenarioConfig) {
  const tmp = mkdtempSync(join(tmpdir(), 'gbrain-l3-' + cfg.id + '-'));
  const workRepo = join(tmp, 'checkout');
  const binDir = join(tmp, 'bin');
  const fixtureDir = join(tmp, 'fixtures');
  const runnerTemp = join(tmp, 'runner-temp');
  const privateTemplateTree = join(tmp, 'template-tree');
  const privatePluginDist = join(tmp, 'plugin-dist');
  const stateFile = join(tmp, 'state.json');
  const ghLog = join(tmp, 'gh-calls.jsonl');
  const gitLog = join(tmp, 'git-calls.jsonl');

  try {
    mkdirSync(workRepo, { recursive: true });
    mkdirSync(fixtureDir, { recursive: true });
    mkdirSync(runnerTemp, { recursive: true });
    mkdirSync(privateTemplateTree, { recursive: true });
    mkdirSync(privatePluginDist, { recursive: true });
    writeFileSync(ghLog, '');
    writeFileSync(gitLog, '');

    writeFileSync(join(workRepo, 'VERSION'), cfg.version + '\n');
    mkdirSync(join(workRepo, 'templates/bootstrap/template-repo'), { recursive: true });
    writeFileSync(join(workRepo, 'templates/bootstrap/template-repo/README.md'), 'synthetic template v' + cfg.version + '\n');
    writeFileSync(join(privateTemplateTree, 'README.md'), 'synthetic template tree v' + cfg.version + '\n');
    writeFileSync(join(privatePluginDist, 'plugin.json'), JSON.stringify({ version: cfg.version }) + '\n');

    execFileSync('ln', ['-s', join(ROOT, 'scripts'), join(workRepo, 'scripts')]);
    execFileSync('ln', ['-s', join(ROOT, 'src'), join(workRepo, 'src')]);
    execFileSync('ln', ['-s', join(ROOT, 'node_modules'), join(workRepo, 'node_modules')]);

    const completeC = buildCompleteReleaseFixture('v' + VER_C, fixtureDir);
    const completeB = buildCompleteReleaseFixture('v' + VER_B, fixtureDir);
    const targetTag = 'v' + cfg.version;
    const releases: FakeState['releases'] = {
      ['v' + VER_C]: completeC,
      ['v' + VER_B]: completeB,
    };
    if (cfg.releaseState === 'complete') {
      releases[targetTag] = buildCompleteReleaseFixture(targetTag, fixtureDir);
    } else if (cfg.releaseState === 'incomplete') {
      releases[targetTag] = buildIncompleteReleaseFixture(targetTag);
    } else {
      delete releases[targetTag];
    }

    const mkRun = (id: number, sha: string, conclusion: string) => ({
      id, run_number: id, run_attempt: 1, status: 'completed', conclusion,
      head_sha: sha, head_branch: 'master', event: 'push',
      html_url: 'https://synthetic.invalid/' + SYNTH_REPO + '/actions/runs/' + id,
    });

    const defaultRefs: FakeState['remoteRefs'] = {
      stable: { sha: SHA_C, version: VER_C, annotated: true },
      latestStable: { sha: SHA_B, version: VER_B, annotated: false },
      templateMain: { version: VER_B, commitMessage: 'gbrain v' + VER_B + ' template (tree bbbb)' },
      codexPlugin: { version: VER_B, commitMessage: 'gbrain v' + VER_B + ' codex/claude plugin dist' },
    };

    const state: FakeState = {
      releases,
      workflowRuns: {
        [cfg.sha]: {
          'test.yml': [mkRun(101, cfg.sha, cfg.ciConclusion)],
          'e2e.yml': [mkRun(102, cfg.sha, 'success')],
        },
      },
      macosRuns: [{ ...mkRun(103, cfg.macosSha ?? cfg.sha, 'success'), event: 'workflow_dispatch' }],
      commits: {
        [SHA_C]: { firstParent: null, version: VER_C },
        [SHA_A]: { firstParent: SHA_C, version: VER_A },
        [SHA_B]: { firstParent: SHA_A, version: VER_B },
        [SHA_E]: { firstParent: SHA_B, version: VER_B },
        [SHA_D]: { firstParent: SHA_B, version: VER_D },
      },
      apiErrors: cfg.apiErrors,
      midFlightMutate: cfg.midFlightMutate,
      remoteRefs: {
        ...defaultRefs,
        ...(cfg.initialRefs ?? {}),
      },
    };
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
    writeStubs(binDir);

    const initialRefs = structuredClone(state.remoteRefs);
    const bunDir = dirname(process.execPath);
    const baseEnv: Record<string, string> = {
      PATH: binDir + ':' + bunDir + ':/usr/bin:/bin',
      HOME: tmp,
      TMPDIR: tmp,
      RUNNER_TEMP: runnerTemp,
      GITHUB_REPOSITORY: SYNTH_REPO,
      GITHUB_REF: 'refs/heads/master',
      GITHUB_SHA: cfg.sha,
      GITHUB_EVENT_NAME: cfg.event,
      GITHUB_RUN_ID: '999001',
      GBRAIN_REQUIRE_MLDSA65_SIGNING: 'false',
      L3_STATE_FILE: stateFile,
      L3_GH_LOG: ghLog,
      L3_GIT_LOG: gitLog,
      L3_REAL_GIT: REAL_GIT,
    };

    const versionStepScript = requireStepRun('version', s => s.id === 'v');
    const stableGuardScript = requireStepRun('release', s => s.name === 'Refuse to republish the current stable release');
    const advanceLatestStableScript = requireStepRun('release', s => s.name === 'Advance latest-stable to this release commit');
    const createReleaseStep = findStep('release', s => s.name === 'Create release')!;
    const templateGateScript = requireStepRun('publish-template', s => s.id === 'gate');
    const templatePointerGateStep = findStep('publish-template', s => s.id === 'pointer-gate');
    const templatePushStep = findStep('publish-template', s => s.name === 'Force-push the template repo')!;
    const codexPointerGateStep = findStep('publish-codex-plugin', s => s.id === 'pointer-gate');
    const codexPushStep = findStep('publish-codex-plugin', s => s.name === 'Force-push the codex-plugin branch')!;

    let versionOutputs: Record<string, string> = { version: cfg.version, exists: 'false' };
    let ciGateExit: number | null = null;
    let ciGateOutputs: Record<string, string> = { publish: 'true', sha: cfg.sha };
    let stableGuardExit: number | null = null;
    let createReleaseGuardPassed = false;
    let latestStableExit: number | null = null;
    let templateGateOutputs: Record<string, string> = {};
    let templatePointerGateExit: number | null = null;
    let templatePointerGateOutputs: Record<string, string> = {};
    let templatePushExit: number | null = null;
    let codexPointerGateExit: number | null = null;
    let codexPointerGateOutputs: Record<string, string> = {};
    let codexPushExit: number | null = null;

    let runDownstreamPublish = false;

    if (cfg.failedJobsOnly) {
      runDownstreamPublish = true;
    } else {
      const verOutFile = join(tmp, 'version.out');
      writeFileSync(verOutFile, '');
      const verRes = spawnSync('bash', ['-euo', 'pipefail', '-c', versionStepScript], {
        cwd: workRepo,
        encoding: 'utf8',
        env: { ...baseEnv, GITHUB_OUTPUT: verOutFile },
      });
      versionOutputs = parseGithubOutput(verOutFile);

      const shouldRunCiGate = verRes.status === 0 && versionOutputs.exists === 'false';
      if (shouldRunCiGate) {
        const gateOutFile = join(tmp, 'gate.out');
        writeFileSync(gateOutFile, '');
        const gateRes = spawnSync(
          process.execPath,
          [
            join(ROOT, 'scripts/release-gate.ts'),
            '--sha', cfg.sha,
            '--version', versionOutputs.version!,
            '--ref', 'refs/heads/master',
            '--event', cfg.event,
            '--repo', SYNTH_REPO,
            '--output', gateOutFile,
          ],
          { cwd: ROOT, encoding: 'utf8', env: baseEnv },
        );
        ciGateExit = gateRes.status;
        ciGateOutputs = parseGithubOutput(gateOutFile);
      }

      const shouldRunRelease = shouldRunCiGate && ciGateExit === 0 && ciGateOutputs.publish === 'true';
      if (shouldRunRelease) {
        const guardRes = spawnSync('bash', ['-euo', 'pipefail', '-c', stableGuardScript], {
          cwd: workRepo,
          encoding: 'utf8',
          env: { ...baseEnv, RELEASE_SHA: ciGateOutputs.sha!, RELEASE_VERSION: versionOutputs.version! },
        });
        stableGuardExit = guardRes.status;

        if (stableGuardExit === 0) {
          createReleaseGuardPassed = true;
          const advSummary = join(tmp, 'adv-summary.md');
          writeFileSync(advSummary, '');
          const advRes = spawnSync('bash', ['-euo', 'pipefail', '-c', advanceLatestStableScript], {
            cwd: workRepo,
            encoding: 'utf8',
            env: {
              ...baseEnv,
              RELEASE_SHA: ciGateOutputs.sha!,
              RELEASE_VERSION: versionOutputs.version!,
              GITHUB_STEP_SUMMARY: advSummary,
            },
          });
          latestStableExit = advRes.status;
          runDownstreamPublish = latestStableExit === 0;
        }
      }
    }

    if (runDownstreamPublish) {
      const tplGateOut = join(tmp, 'tpl-gate.out');
      const tplSummary = join(tmp, 'tpl-summary.md');
      writeFileSync(tplGateOut, '');
      writeFileSync(tplSummary, '');
      const tplGateRes = spawnSync('bash', ['-euo', 'pipefail', '-c', templateGateScript], {
        cwd: workRepo,
        encoding: 'utf8',
        env: {
          ...baseEnv,
          TEMPLATE_REPO_PAT: 'synthetic-fake-pat-not-real',
          TEMPLATE_REPO: SYNTH_TEMPLATE_REPO,
          GITHUB_OUTPUT: tplGateOut,
          GITHUB_STEP_SUMMARY: tplSummary,
        },
      });
      templateGateOutputs = parseGithubOutput(tplGateOut);

      let allowTemplatePush = tplGateRes.status === 0 && templateGateOutputs.publish === 'true';
      if (allowTemplatePush && templatePointerGateStep?.run) {
        const ptrOut = join(tmp, 'tpl-ptr.out');
        writeFileSync(ptrOut, '');
        const ptrRes = spawnSync('bash', ['-euo', 'pipefail', '-c', templatePointerGateStep.run], {
          cwd: workRepo,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            TEMPLATE_REPO_PAT: 'synthetic-fake-pat-not-real',
            TEMPLATE_REPO: SYNTH_TEMPLATE_REPO,
            RELEASE_VERSION: versionOutputs.version!,
            RELEASE_SHA: ciGateOutputs.sha!,
            GITHUB_OUTPUT: ptrOut,
            GITHUB_STEP_SUMMARY: tplSummary,
          },
        });
        templatePointerGateExit = ptrRes.status;
        templatePointerGateOutputs = parseGithubOutput(ptrOut);
        if (ptrRes.status !== 0) {
          allowTemplatePush = false;
        } else if (String(templatePushStep.if ?? '').includes("steps.pointer-gate.outputs.advance == 'true'")) {
          allowTemplatePush = templatePointerGateOutputs.advance === 'true';
        }
      }

      if (allowTemplatePush) {
        const isolatedTplPush = isolateStagingPaths(templatePushStep.run!, privateTemplateTree, privatePluginDist);
        const tplPushRes = spawnSync('bash', ['-euo', 'pipefail', '-c', isolatedTplPush], {
          cwd: workRepo,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            TEMPLATE_REPO_PAT: 'synthetic-fake-pat-not-real',
            TEMPLATE_REPO: SYNTH_TEMPLATE_REPO,
            RELEASE_VERSION: versionOutputs.version!,
            RELEASE_SHA: ciGateOutputs.sha!,
            EXPECTED_REF_STATE: templatePointerGateOutputs.expected_ref_state ?? '',
            EXPECTED_REF_OID: templatePointerGateOutputs.expected_ref_oid ?? '',
          },
        });
        templatePushExit = tplPushRes.status;
      }

      const codexSummary = join(tmp, 'codex-summary.md');
      writeFileSync(codexSummary, '');
      let allowCodexPush = true;
      if (codexPointerGateStep?.run) {
        const ptrOut = join(tmp, 'codex-ptr.out');
        writeFileSync(ptrOut, '');
        const ptrRes = spawnSync('bash', ['-euo', 'pipefail', '-c', codexPointerGateStep.run], {
          cwd: workRepo,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            RELEASE_VERSION: versionOutputs.version!,
            RELEASE_SHA: ciGateOutputs.sha!,
            GITHUB_OUTPUT: ptrOut,
            GITHUB_STEP_SUMMARY: codexSummary,
          },
        });
        codexPointerGateExit = ptrRes.status;
        codexPointerGateOutputs = parseGithubOutput(ptrOut);
        if (ptrRes.status !== 0) {
          allowCodexPush = false;
        } else if (String(codexPushStep.if ?? '').includes("steps.pointer-gate.outputs.advance == 'true'")) {
          allowCodexPush = codexPointerGateOutputs.advance === 'true';
        }
      }

      if (allowCodexPush) {
        const isolatedCodexPush = isolateStagingPaths(codexPushStep.run!, privateTemplateTree, privatePluginDist);
        const codexPushRes = spawnSync('bash', ['-euo', 'pipefail', '-c', isolatedCodexPush], {
          cwd: workRepo,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            RELEASE_VERSION: versionOutputs.version!,
            GH_TOKEN: 'synthetic-fake-token-not-real',
            EXPECTED_REF_STATE: codexPointerGateOutputs.expected_ref_state ?? '',
            EXPECTED_REF_OID: codexPointerGateOutputs.expected_ref_oid ?? '',
          },
        });
        codexPushExit = codexPushRes.status;
      }
    }

    const finalState = JSON.parse(readFileSync(stateFile, 'utf8')) as FakeState;
    const gitCalls = readFileSync(gitLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const gitPushes = gitCalls.filter((c: { subcmd: string }) => c.subcmd === 'push');

    return {
      versionOutputs,
      ciGateExit,
      ciGateOutputs,
      stableGuardExit,
      createReleaseGuardPassed,
      createReleaseConfig: {
        prerelease: createReleaseStep.with?.prerelease,
        make_latest: createReleaseStep.with?.make_latest,
      },
      latestStableExit,
      templatePointerGateExit,
      templatePointerGateOutputs,
      templatePushExit,
      codexPointerGateExit,
      codexPointerGateOutputs,
      codexPushExit,
      gitPushes,
      initialRefs,
      finalRefs: finalState.remoteRefs,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('release.yml L3 offline control matrix (GST-6566)', () => {
  test('S1a: retrying incomplete older release A repairs vA without rewinding latest-stable, template-repo:main, or codex-plugin', async () => {
    const res = runOfflineScenario({
      id: 's1a',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'incomplete',
      ciConclusion: 'success',
    });
    expect(res.versionOutputs.exists).toBe('false');
    expect(res.ciGateOutputs.publish).toBe('true');
    expect(res.stableGuardExit).toBe(0);
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.createReleaseConfig).toEqual({ prerelease: true, make_latest: 'false' });
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePointerGateExit).toBe(0);
    expect(res.templatePointerGateOutputs.advance).toBe('false');
    expect(res.codexPointerGateExit).toBe(0);
    expect(res.codexPointerGateOutputs.advance).toBe('false');
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.latestStable?.version).toBe(VER_B);
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
    expect(res.finalRefs.stable?.sha).toBe(SHA_C);

    const observedLatest = res.finalRefs.latestStable!.version;
    const alpha = await fetchAlphaRelease((async (url: string | URL) => {
      const s = String(url);
      if (s.endsWith('/latest-stable/VERSION')) return new Response(observedLatest + '\n', { status: 200 });
      if (s.endsWith('/releases/tags/v' + observedLatest)) {
        return new Response(JSON.stringify({
          tag_name: 'v' + observedLatest,
          assets: [{ name: 'gbrain-linux-x64.tar.xz', browser_download_url: 'https://synthetic.invalid/b.tar.xz' }],
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch);
    expect(alpha?.tag).toBe('v' + VER_B);
  });

  test('S1b: retrying never-published older release A repairs vA without rewinding any moving pointer', () => {
    const res = runOfflineScenario({
      id: 's1b',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'missing',
      ciConclusion: 'success',
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).toBe(0);
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.latestStable?.version).toBe(VER_B);
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
    expect(res.finalRefs.stable?.sha).toBe(SHA_C);
  });

  test('S2: already-complete older release A short-circuits in version job', () => {
    const res = runOfflineScenario({
      id: 's2',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'complete',
      ciConclusion: 'success',
    });
    expect(res.versionOutputs.exists).toBe('true');
    expect(res.ciGateExit).toBeNull();
    expect(res.gitPushes).toHaveLength(0);
  });

  test('S3: incomplete older release A with red CI fails in ci-gate', () => {
    const res = runOfflineScenario({
      id: 's3',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'incomplete',
      ciConclusion: 'failure',
    });
    expect(res.ciGateExit).toBe(1);
    expect(res.ciGateOutputs.publish).toBe('false');
    expect(res.gitPushes).toHaveLength(0);
  });

  test('S3m: green CI without a macOS run on the same code fails in ci-gate', () => {
    const res = runOfflineScenario({ id: 's3m', event: 'push', sha: SHA_A, version: VER_A, releaseState: 'incomplete', ciConclusion: 'success', macosSha: SHA_C });
    expect(res.ciGateExit).toBe(1);
    expect(res.ciGateOutputs.publish).toBe('false');
    expect(res.gitPushes).toHaveLength(0);
  });

  test('S4: workflow_dispatch on stale master HEAD refuses in dispatchTarget', () => {
    const res = runOfflineScenario({
      id: 's4',
      event: 'workflow_dispatch',
      sha: SHA_E,
      version: VER_B,
      releaseState: 'incomplete',
      ciConclusion: 'success',
    });
    expect(res.ciGateExit).toBe(1);
    expect(res.ciGateOutputs.publish).toBe('false');
    expect(res.gitPushes).toHaveLength(0);
  });

  test('S5: incomplete current stable C is refused before Create release or pointer moves', () => {
    const res = runOfflineScenario({
      id: 's5',
      event: 'push',
      sha: SHA_C,
      version: VER_C,
      releaseState: 'incomplete',
      ciConclusion: 'success',
    });
    expect(res.stableGuardExit).toBe(1);
    expect(res.createReleaseGuardPassed).toBe(false);
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.stable?.sha).toBe(SHA_C);
  });

  test('S6: same-version retry of current incomplete B repairs assets and refreshes all 3 moving pointers without rewind', () => {
    const res = runOfflineScenario({
      id: 's6',
      event: 'push',
      sha: SHA_B,
      version: VER_B,
      releaseState: 'incomplete',
      ciConclusion: 'success',
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePushExit).toBe(0);
    expect(res.codexPushExit).toBe(0);
    expect(res.gitPushes.map((p: { marker: string }) => p.marker)).toEqual([
      'latest-stable',
      'template-repo:main',
      'codex-plugin',
    ]);
    expect(res.finalRefs.latestStable?.version).toBe(VER_B);
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
    expect(res.finalRefs.stable?.sha).toBe(SHA_C);
  });

  test('S7: forward release D > B publishes assets and advances all 3 moving pointers cleanly', () => {
    const res = runOfflineScenario({
      id: 's7',
      event: 'push',
      sha: SHA_D,
      version: VER_D,
      releaseState: 'missing',
      ciConclusion: 'success',
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePushExit).toBe(0);
    expect(res.codexPushExit).toBe(0);
    expect(res.gitPushes.map((p: { marker: string }) => p.marker)).toEqual([
      'latest-stable',
      'template-repo:main',
      'codex-plugin',
    ]);
    expect(compareVersions(res.finalRefs.latestStable!.version, VER_D)).toBe(0);
    expect(compareVersions(res.finalRefs.templateMain!.version, VER_D)).toBe(0);
    expect(compareVersions(res.finalRefs.codexPlugin!.version, VER_D)).toBe(0);
    expect(res.finalRefs.stable?.sha).toBe(SHA_C);
  });

  test('S8: partial failed-job rerun of publish-template and publish-codex-plugin on older A checks live refs and skips push', () => {
    const res = runOfflineScenario({
      id: 's8',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'incomplete',
      ciConclusion: 'success',
      failedJobsOnly: true,
    });
    expect(res.templatePointerGateExit).toBe(0);
    expect(res.templatePointerGateOutputs.advance).toBe('false');
    expect(res.codexPointerGateExit).toBe(0);
    expect(res.codexPointerGateOutputs.advance).toBe('false');
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
  });

  test('S9: bootstrap release with no existing latest-stable or stable tags promotes all 3 moving pointers', () => {
    const res = runOfflineScenario({
      id: 's9',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'missing',
      ciConclusion: 'success',
      initialRefs: {
        stable: null,
        latestStable: null,
        templateMain: null,
        codexPlugin: null,
      },
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePushExit).toBe(0);
    expect(res.codexPushExit).toBe(0);
    expect(res.gitPushes.map((p: { marker: string }) => p.marker)).toEqual([
      'latest-stable',
      'template-repo:main',
      'codex-plugin',
    ]);
    expect(res.finalRefs.latestStable?.version).toBe(VER_A);
    expect(res.finalRefs.templateMain?.version).toBe(VER_A);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_A);
  });

  test('S10: absent latest-stable still respects stable floor (annotated tag) and blocks rewind behind stable', () => {
    const res = runOfflineScenario({
      id: 's10',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'incomplete',
      ciConclusion: 'success',
      initialRefs: {
        stable: { sha: SHA_B, version: VER_B, annotated: true },
        latestStable: null,
      },
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePointerGateOutputs.advance).toBe('false');
    expect(res.codexPointerGateOutputs.advance).toBe('false');
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.latestStable).toBeNull();
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
  });

  test('S11: transient GitHub API error fails closed with zero pointer pushes', () => {
    const res = runOfflineScenario({
      id: 's11',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'incomplete',
      ciConclusion: 'success',
      apiErrors: {
        'git/ref/tags/latest-stable': { status: 500, message: 'Internal Server Error' },
      },
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).not.toBe(0);
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.latestStable?.version).toBe(VER_B);
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
  });

  test('S12a: missing latest-stable with stable C < A < B still blocks rewind of latest-stable, template-repo:main, and codex-plugin', () => {
    const res = runOfflineScenario({
      id: 's12a',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'incomplete',
      ciConclusion: 'success',
      initialRefs: {
        stable: { sha: SHA_C, version: VER_C, annotated: true },
        latestStable: null,
        templateMain: { version: VER_B, commitMessage: 'gbrain v' + VER_B + ' template (tree deadbeef)' },
        codexPlugin: { version: VER_B, commitMessage: 'gbrain v' + VER_B + ' codex/claude plugin dist (history-less; source: the release commit)' },
      },
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePointerGateOutputs.advance).toBe('false');
    expect(res.templatePointerGateOutputs.current_ref).toBe('branch:' + SYNTH_TEMPLATE_REPO + ':main');
    expect(res.codexPointerGateOutputs.advance).toBe('false');
    expect(res.codexPointerGateOutputs.current_ref).toBe('branch:codex-plugin');
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.latestStable).toBeNull();
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
  });

  test('S12b: manually rolled-back latest-stable at C < A < B still blocks older repair A from overwriting B distribution branches', () => {
    const res = runOfflineScenario({
      id: 's12b',
      event: 'push',
      sha: SHA_A,
      version: VER_A,
      releaseState: 'incomplete',
      ciConclusion: 'success',
      initialRefs: {
        stable: { sha: SHA_C, version: VER_C, annotated: true },
        latestStable: { sha: SHA_C, version: VER_C, annotated: false },
        templateMain: { version: VER_B, commitMessage: 'gbrain v' + VER_B + ' template (tree deadbeef)' },
        codexPlugin: { version: VER_B, commitMessage: 'gbrain v' + VER_B + ' codex/claude plugin dist (history-less; source: the release commit)' },
      },
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePointerGateOutputs.advance).toBe('false');
    expect(res.codexPointerGateOutputs.advance).toBe('false');
    expect(res.gitPushes).toHaveLength(0);
    expect(res.finalRefs.latestStable?.version).toBe(VER_C);
    expect(res.finalRefs.templateMain?.version).toBe(VER_B);
    expect(res.finalRefs.codexPlugin?.version).toBe(VER_B);
  });

  test('S13a: mid-flight update to latest-stable between check and push fails closed via --force-with-lease', () => {
    const res = runOfflineScenario({
      id: 's13a',
      event: 'push',
      sha: SHA_B,
      version: VER_B,
      releaseState: 'incomplete',
      ciConclusion: 'success',
      midFlightMutate: {
        'latest-stable': { sha: SHA_D, version: VER_D, annotated: false },
      },
    });
    expect(res.createReleaseGuardPassed).toBe(true);
    expect(res.latestStableExit).not.toBe(0);
    expect(res.templatePushExit).toBeNull();
    expect(res.codexPushExit).toBeNull();
    expect(res.gitPushes).toHaveLength(1);
    expect(res.gitPushes[0]).toMatchObject({ marker: 'latest-stable', rejected: true, reason: 'stale info', leaseOid: SHA_B, actualOid: SHA_D });
    expect(res.finalRefs.latestStable?.sha).toBe(SHA_D);
    expect(res.finalRefs.latestStable?.version).toBe(VER_D);
  });

  test('S13b: mid-flight update to template-repo:main between pointer-gate and push fails closed via --force-with-lease', () => {
    const res = runOfflineScenario({
      id: 's13b',
      event: 'push',
      sha: SHA_D,
      version: VER_D,
      releaseState: 'missing',
      ciConclusion: 'success',
      midFlightMutate: {
        'template-repo:main': { version: VER_D, commitMessage: 'gbrain v' + VER_D + ' template (tree manual)', rawOid: '6666666666666666666666666666666666666666' },
      },
    });
    expect(res.latestStableExit).toBe(0);
    expect(res.templatePointerGateOutputs.expected_ref_state).toBe('present');
    expect(res.templatePointerGateOutputs.expected_ref_oid).toBe('7777777777777777777777777777777777777777');
    expect(res.templatePushExit).not.toBe(0);
    const tplPush = res.gitPushes.find((p: { marker: string }) => p.marker === 'template-repo:main');
    expect(tplPush).toMatchObject({ marker: 'template-repo:main', rejected: true, reason: 'stale info', leaseOid: '7777777777777777777777777777777777777777', actualOid: '6666666666666666666666666666666666666666' });
    expect(res.finalRefs.templateMain?.rawOid).toBe('6666666666666666666666666666666666666666');
  });

  test('S13c: mid-flight update to codex-plugin between pointer-gate and push fails closed via --force-with-lease', () => {
    const res = runOfflineScenario({
      id: 's13c',
      event: 'push',
      sha: SHA_D,
      version: VER_D,
      releaseState: 'missing',
      ciConclusion: 'success',
      midFlightMutate: {
        'codex-plugin': { version: VER_D, commitMessage: 'gbrain v' + VER_D + ' codex/claude plugin dist (manual)', rawOid: '5555555555555555555555555555555555555555' },
      },
    });
    expect(res.latestStableExit).toBe(0);
    expect(res.codexPointerGateOutputs.expected_ref_state).toBe('present');
    expect(res.codexPointerGateOutputs.expected_ref_oid).toBe('8888888888888888888888888888888888888888');
    expect(res.codexPushExit).not.toBe(0);
    const plgPush = res.gitPushes.find((p: { marker: string }) => p.marker === 'codex-plugin');
    expect(plgPush).toMatchObject({ marker: 'codex-plugin', rejected: true, reason: 'stale info', leaseOid: '8888888888888888888888888888888888888888', actualOid: '5555555555555555555555555555555555555555' });
    expect(res.finalRefs.codexPlugin?.rawOid).toBe('5555555555555555555555555555555555555555');
  });

  test('S13d: real local bare-repo git --force-with-lease enforces raw OID, annotated tag OID, and must-be-absent bootstrap on all 3 refs', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-l3-realgit-'));
    const gitEnv = { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const runGit = (cwd: string, args: string[]) => spawnSync(REAL_GIT, args, { cwd, encoding: 'utf8', env: gitEnv });
    try {
      const bare = join(tmp, 'remote.git');
      const work = join(tmp, 'work');
      expect(runGit(tmp, ['init', '--bare', '-q', bare]).status).toBe(0);
      expect(runGit(tmp, ['init', '-q', '-b', 'main', work]).status).toBe(0);
      expect(runGit(work, ['config', 'user.name', 'test']).status).toBe(0);
      expect(runGit(work, ['config', 'user.email', 'test@example.com']).status).toBe(0);
      expect(runGit(work, ['remote', 'add', 'origin', bare]).status).toBe(0);

      writeFileSync(join(work, 'f'), '1\n');
      expect(runGit(work, ['add', 'f']).status).toBe(0);
      expect(runGit(work, ['commit', '-q', '-m', 'c1']).status).toBe(0);
      const c1 = runGit(work, ['rev-parse', 'HEAD']).stdout.trim();

      writeFileSync(join(work, 'f'), '2\n');
      expect(runGit(work, ['add', 'f']).status).toBe(0);
      expect(runGit(work, ['commit', '-q', '-m', 'c2']).status).toBe(0);
      const c2 = runGit(work, ['rev-parse', 'HEAD']).stdout.trim();

      writeFileSync(join(work, 'f'), '3\n');
      expect(runGit(work, ['add', 'f']).status).toBe(0);
      expect(runGit(work, ['commit', '-q', '-m', 'c3']).status).toBe(0);
      const c3 = runGit(work, ['rev-parse', 'HEAD']).stdout.trim();

      // 1. latest-stable: bootstrap must-be-absent creates tag, rejects when already present, enforces raw annotated OID
      expect(runGit(work, ['push', '--force-with-lease=refs/tags/latest-stable:', 'origin', c1 + ':refs/tags/latest-stable']).status).toBe(0);
      expect(runGit(work, ['push', '--force-with-lease=refs/tags/latest-stable:', 'origin', c2 + ':refs/tags/latest-stable']).status).not.toBe(0);
      expect(runGit(work, ['push', '--force-with-lease=refs/tags/latest-stable:' + c3, 'origin', c2 + ':refs/tags/latest-stable']).status).not.toBe(0);
      expect(runGit(work, ['push', '--force-with-lease=refs/tags/latest-stable:' + c1, 'origin', c2 + ':refs/tags/latest-stable']).status).toBe(0);
      expect(runGit(bare, ['rev-parse', 'refs/tags/latest-stable']).stdout.trim()).toBe(c2);

      expect(runGit(work, ['tag', '-a', '-m', 'ann', 'ann-tag', c2]).status).toBe(0);
      const annOid = runGit(work, ['rev-parse', 'ann-tag']).stdout.trim();
      expect(runGit(work, ['push', '--force-with-lease=refs/tags/latest-stable:' + c2, 'origin', 'refs/tags/ann-tag:refs/tags/latest-stable']).status).toBe(0);
      expect(runGit(work, ['push', '--force-with-lease=refs/tags/latest-stable:' + c2, 'origin', c3 + ':refs/tags/latest-stable']).status).not.toBe(0);
      expect(runGit(work, ['push', '--force-with-lease=refs/tags/latest-stable:' + annOid, 'origin', c3 + ':refs/tags/latest-stable']).status).toBe(0);
      expect(runGit(bare, ['rev-parse', 'refs/tags/latest-stable']).stdout.trim()).toBe(c3);

      // 2. Orphan branches (template-repo:main and codex-plugin): absent bootstrap, stale rejection, exact OID replacement
      for (const branch of ['main', 'codex-plugin']) {
        const d1 = join(tmp, 'orphan-' + branch + '-1');
        const d2 = join(tmp, 'orphan-' + branch + '-2');
        const d3 = join(tmp, 'orphan-' + branch + '-3');
        for (const [d, msg] of [[d1, 'v1'], [d2, 'v2'], [d3, 'v3']] as const) {
          expect(runGit(tmp, ['init', '-q', '-b', branch, d]).status).toBe(0);
          expect(runGit(d, ['config', 'user.name', 'test']).status).toBe(0);
          expect(runGit(d, ['config', 'user.email', 'test@example.com']).status).toBe(0);
          writeFileSync(join(d, 'x'), msg + '\n');
          expect(runGit(d, ['add', 'x']).status).toBe(0);
          expect(runGit(d, ['commit', '-q', '-m', msg]).status).toBe(0);
        }
        const o1 = runGit(d1, ['rev-parse', 'HEAD']).stdout.trim();
        const o2 = runGit(d2, ['rev-parse', 'HEAD']).stdout.trim();
        const refspec = branch === 'main' ? 'HEAD:main' : 'codex-plugin';
        expect(runGit(d1, ['push', '--force-with-lease=refs/heads/' + branch + ':', bare, refspec]).status).toBe(0);
        expect(runGit(d2, ['push', '--force-with-lease=refs/heads/' + branch + ':', bare, refspec]).status).not.toBe(0);
        expect(runGit(d2, ['push', '--force-with-lease=refs/heads/' + branch + ':' + o1, bare, refspec]).status).toBe(0);
        expect(runGit(d3, ['push', '--force-with-lease=refs/heads/' + branch + ':' + o1, bare, refspec]).status).not.toBe(0);
        expect(runGit(bare, ['rev-parse', 'refs/heads/' + branch]).stdout.trim()).toBe(o2);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
import { apiDeps, compareReleaseVersions, evaluatePointerAdvance, parseDestinationCommitVersion, selectDestToken, withRateLimitRetry, type PointerGuardDeps } from '../../scripts/release-pointer-guard.ts';
import type { GitHubClient } from '../../scripts/lib/gh-issue.ts';

describe('scripts/release-pointer-guard.ts unit & contract tests (GST-6566)', () => {
  test('compareReleaseVersions orders 3- and 4-segment versions numerically and rejects invalid or v-prefixed strings', () => {
    expect(compareReleaseVersions('0.60.999.0', '0.60.1000.0')).toBe(-1);
    expect(compareReleaseVersions('0.60.1000.0', '0.60.999.0')).toBe(1);
    expect(compareReleaseVersions('0.60.902.0', '0.60.902.0')).toBe(0);
    expect(compareReleaseVersions('0.41.38', '0.41.38.0')).toBe(0);
    expect(compareReleaseVersions('0.41.38', '0.41.38.1')).toBe(-1);
    expect(() => compareReleaseVersions('v0.60.901.0', '0.60.902.0')).toThrow('Invalid VERSION');
    expect(() => compareReleaseVersions('0.60', '0.60.902.0')).toThrow('Invalid VERSION');
    expect(() => compareReleaseVersions('not-a-version', '0.60.902.0')).toThrow('Invalid VERSION');
  });

  test('evaluatePointerAdvance enforces max(latest-stable, stable), ties, bootstrap verification, and strict input checks', async () => {
    const mkDeps = (tags: Partial<Record<'latest-stable' | 'stable', string | null>>, versions: Record<string, string>): PointerGuardDeps => ({
      async resolveTagCommit(tag) { return tags[tag] ?? null; },
      async versionAt(sha) {
        const v = versions[sha];
        if (v === undefined) throw new Error('missing ' + sha);
        return v;
      },
    });

    // Older than latest-stable skips
    const older = await evaluatePointerAdvance(
      mkDeps({ 'latest-stable': SHA_B, stable: SHA_C }, { [SHA_A]: VER_A, [SHA_B]: VER_B, [SHA_C]: VER_C }),
      { sha: SHA_A, version: VER_A, pointer: 'latest-stable' },
    );
    expect(older).toMatchObject({ kind: 'skip', floorRef: 'latest-stable', floorVersion: VER_B });

    // Tie between latest-stable and stable prefers latest-stable as floorRef and allows same-version retry
    const tie = await evaluatePointerAdvance(
      mkDeps({ 'latest-stable': SHA_B, stable: SHA_B }, { [SHA_B]: VER_B }),
      { sha: SHA_B, version: VER_B, pointer: 'codex-plugin' },
    );
    expect(tie).toMatchObject({ kind: 'advance', mode: 'same-version', floorRef: 'latest-stable', floorVersion: VER_B });

    // When stable is newer than latest-stable, stable is the floor
    const behindStable = await evaluatePointerAdvance(
      mkDeps({ 'latest-stable': SHA_C, stable: SHA_B }, { [SHA_A]: VER_A, [SHA_C]: VER_C, [SHA_B]: VER_B }),
      { sha: SHA_A, version: VER_A, pointer: 'template-repo:main' },
    );
    expect(behindStable).toMatchObject({ kind: 'skip', floorRef: 'stable', floorVersion: VER_B });

    // Destination branch floor overrides missing or older tags
    const behindDest = await evaluatePointerAdvance(
      {
        ...mkDeps({ 'latest-stable': null, stable: SHA_C }, { [SHA_A]: VER_A, [SHA_C]: VER_C }),
        destinationBranchRef: 'refs/heads/codex-plugin',
        async resolveDestinationVersion() { return { ref: 'branch:codex-plugin', branchRef: 'refs/heads/codex-plugin', rawOid: '8888888888888888888888888888888888888888', version: VER_B }; },
      },
      { sha: SHA_A, version: VER_A, pointer: 'codex-plugin' },
    );
    expect(behindDest).toMatchObject({ kind: 'skip', floorRef: 'branch:codex-plugin', floorVersion: VER_B });

    // Target commit VERSION is verified on every path (bootstrap, same-version, forward)
    const bootOk = await evaluatePointerAdvance(
      mkDeps({}, { [SHA_A]: VER_A }),
      { sha: SHA_A, version: VER_A, pointer: 'latest-stable' },
    );
    expect(bootOk).toMatchObject({
      kind: 'advance',
      mode: 'bootstrap',
      floorRef: null,
      floorVersion: null,
      expectedRef: { ref: 'refs/tags/latest-stable', state: 'absent', oid: null },
    });

    // Absent destination branch during initial bootstrap after release advances latest-stable (no stable tag) emits absent lease
    const branchBootOk = await evaluatePointerAdvance(
      {
        ...mkDeps({ 'latest-stable': SHA_A, stable: null }, { [SHA_A]: VER_A }),
        destinationBranchRef: 'refs/heads/main',
        async resolveDestinationVersion() { return null; },
      },
      { sha: SHA_A, version: VER_A, pointer: 'template-repo:main' },
    );
    expect(branchBootOk).toMatchObject({
      kind: 'advance',
      mode: 'bootstrap',
      expectedRef: { ref: 'refs/heads/main', state: 'absent', oid: null },
    });

    // Absent target ref outside verified bootstrap (e.g. stable already exists) fails closed instead of issuing must-be-absent
    await expect(evaluatePointerAdvance(
      mkDeps({ 'latest-stable': null, stable: SHA_C }, { [SHA_C]: VER_C, [SHA_D]: VER_D }),
      { sha: SHA_D, version: VER_D, pointer: 'latest-stable' },
    )).rejects.toThrow('outside verified bootstrap');
    await expect(evaluatePointerAdvance(
      {
        ...mkDeps({ 'latest-stable': SHA_B, stable: SHA_C }, { [SHA_B]: VER_B, [SHA_C]: VER_C, [SHA_D]: VER_D }),
        destinationBranchRef: 'refs/heads/main',
        async resolveDestinationVersion() { return null; },
      },
      { sha: SHA_D, version: VER_D, pointer: 'template-repo:main' },
    )).rejects.toThrow('outside verified bootstrap');

    // Annotated latest-stable tag exposes raw tag object OID for --force-with-lease
    const annAdvance = await evaluatePointerAdvance(
      {
        async resolveTagCommit(tag) { return tag === 'latest-stable' ? { rawOid: TAG_OBJ_STABLE, commitSha: SHA_B } : null; },
        async versionAt(sha) { return sha === SHA_B ? VER_B : VER_D; },
      },
      { sha: SHA_D, version: VER_D, pointer: 'latest-stable' },
    );
    expect(annAdvance).toMatchObject({
      kind: 'advance',
      mode: 'forward',
      expectedRef: { ref: 'refs/tags/latest-stable', state: 'present', oid: TAG_OBJ_STABLE },
    });
    await expect(evaluatePointerAdvance(
      mkDeps({}, { [SHA_A]: VER_B }),
      { sha: SHA_A, version: VER_A, pointer: 'latest-stable' },
    )).rejects.toThrow('expected ' + VER_A);
    await expect(evaluatePointerAdvance(
      mkDeps({ 'latest-stable': SHA_B }, { [SHA_B]: VER_B, [SHA_D]: VER_B }),
      { sha: SHA_D, version: VER_D, pointer: 'latest-stable' },
    )).rejects.toThrow('expected ' + VER_D);

    // Rejects invalid SHA
    await expect(evaluatePointerAdvance(
      mkDeps({}, { [SHA_A]: VER_A }),
      { sha: 'not-a-sha', version: VER_A, pointer: 'latest-stable' },
    )).rejects.toThrow('Invalid release SHA');
  });

  test('apiDeps resolves lightweight tags, peels multi-hop annotated tags, and fails closed on non-404 errors or malformed payloads', async () => {
    const TAG1 = '1'.repeat(40);
    const TAG2 = '2'.repeat(40);
    const seenPaths: string[] = [];
    const client = (routes: Record<string, unknown | (() => never)>): GitHubClient => ({
      async request<T>(_m: string, path: string): Promise<T> {
        seenPaths.push(path);
        const handler = routes[path];
        if (typeof handler === 'function') return (handler as () => T)();
        if (handler === undefined) throw Object.assign(new Error('404 ' + path), { status: 404 });
        return handler as T;
      },
    });

    // Lightweight commit ref + 2-hop annotated tag + multiline base64 VERSION
    const okDeps = apiDeps(client({
      'repos/{repo}/git/ref/tags/latest-stable': { ref: 'refs/tags/latest-stable', object: { type: 'commit', sha: SHA_B } },
      'repos/{repo}/git/ref/tags/stable': { ref: 'refs/tags/stable', object: { type: 'tag', sha: TAG1 } },
      ['repos/{repo}/git/tags/' + TAG1]: { sha: TAG1, object: { type: 'tag', sha: TAG2 } },
      ['repos/{repo}/git/tags/' + TAG2]: { sha: TAG2, object: { type: 'commit', sha: SHA_C } },
      ['repos/{repo}/contents/VERSION?ref=' + SHA_B]: { encoding: 'base64', content: Buffer.from(VER_B + '\n').toString('base64').replace(/(.{4})/g, '$1\n') },
    }));
    expect(await okDeps.resolveTagCommit('latest-stable')).toEqual({ rawOid: SHA_B, commitSha: SHA_B });
    expect(await okDeps.resolveTagCommit('stable')).toEqual({ rawOid: TAG1, commitSha: SHA_C });
    expect(await okDeps.versionAt(SHA_B)).toBe(VER_B);
    // Singular /git/ref/tags/ only (never plural /git/refs/)
    expect(seenPaths.every(p => !p.includes('/git/refs/'))).toBe(true);

    // 404 returns null; 403 rethrows fail-closed
    const missingDeps = apiDeps(client({
      'repos/{repo}/git/ref/tags/stable': () => { throw Object.assign(new Error('forbidden'), { status: 403 }); },
    }));
    expect(await missingDeps.resolveTagCommit('latest-stable')).toBeNull();
    await expect(missingDeps.resolveTagCommit('stable')).rejects.toThrow('forbidden');

    // Unexpected ref, tree object, >5 tag hops, and malformed base64/VERSION all fail closed
    const badRef = apiDeps(client({ 'repos/{repo}/git/ref/tags/latest-stable': { ref: 'refs/tags/latest-stable-2', object: { type: 'commit', sha: SHA_B } } }));
    await expect(badRef.resolveTagCommit('latest-stable')).rejects.toThrow('Unexpected ref');
    const badType = apiDeps(client({ 'repos/{repo}/git/ref/tags/latest-stable': { ref: 'refs/tags/latest-stable', object: { type: 'tree', sha: SHA_B } } }));
    await expect(badType.resolveTagCommit('latest-stable')).rejects.toThrow('Unexpected object type');
    const loopTag = apiDeps(client({
      'repos/{repo}/git/ref/tags/stable': { ref: 'refs/tags/stable', object: { type: 'tag', sha: TAG1 } },
      ['repos/{repo}/git/tags/' + TAG1]: { sha: TAG1, object: { type: 'tag', sha: TAG1 } },
    }));
    await expect(loopTag.resolveTagCommit('stable')).rejects.toThrow('More than 5 annotated tag hops');
    const badB64 = apiDeps(client({ ['repos/{repo}/contents/VERSION?ref=' + SHA_B]: { encoding: 'base64', content: '!!!not-base64!!!' } }));
    await expect(badB64.versionAt(SHA_B)).rejects.toThrow('Malformed base64');
    const badVer = apiDeps(client({ ['repos/{repo}/contents/VERSION?ref=' + SHA_B]: { encoding: 'base64', content: Buffer.from('v0.60.902.0\n').toString('base64') } }));
    await expect(badVer.versionAt(SHA_B)).rejects.toThrow('Invalid VERSION');

    // Destination branch: commit message, fallback plugin.json/README stamp, 404/empty-repo 409 bootstrap, and unparseable fail-closed
    const DEST_SHA = '7'.repeat(40);
    expect(parseDestinationCommitVersion('gbrain v0.60.902.0 template (tree abc)\n\nbody')).toBe('0.60.902.0');
    expect(parseDestinationCommitVersion('manual commit')).toBeNull();
    const destFromCommit = apiDeps(client({}), {
      client: client({
        'repos/{repo}/git/ref/heads/codex-plugin': { ref: 'refs/heads/codex-plugin', object: { type: 'commit', sha: DEST_SHA } },
        ['repos/{repo}/git/commits/' + DEST_SHA]: { message: 'gbrain v' + VER_B + ' codex/claude plugin dist' },
      }),
      branch: 'codex-plugin',
      label: 'codex-plugin',
    });
    expect(await destFromCommit.resolveDestinationVersion!()).toEqual({ ref: 'branch:codex-plugin', branchRef: 'refs/heads/codex-plugin', rawOid: DEST_SHA, version: VER_B });

    const destFromPluginJson = apiDeps(client({}), {
      client: client({
        'repos/{repo}/git/ref/heads/codex-plugin': { ref: 'refs/heads/codex-plugin', object: { type: 'commit', sha: DEST_SHA } },
        ['repos/{repo}/git/commits/' + DEST_SHA]: { message: 'manual refresh' },
        ['repos/{repo}/contents/.codex-plugin/plugin.json?ref=' + DEST_SHA]: { encoding: 'base64', content: Buffer.from(JSON.stringify({ version: VER_B })).toString('base64') },
      }),
      branch: 'codex-plugin',
      label: 'codex-plugin',
    });
    expect(await destFromPluginJson.resolveDestinationVersion!()).toEqual({ ref: 'branch:codex-plugin', branchRef: 'refs/heads/codex-plugin', rawOid: DEST_SHA, version: VER_B });

    const destFromTemplateStamp = apiDeps(client({}), {
      client: client({
        'repos/{repo}/git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: DEST_SHA } },
        ['repos/{repo}/git/commits/' + DEST_SHA]: { message: 'manual template sync' },
        ['repos/{repo}/contents/README.md?ref=' + DEST_SHA]: { encoding: 'base64', content: Buffer.from('# tpl\n<!-- gbrain-template-stamp: ' + VER_B + ' -->\n').toString('base64') },
      }),
      branch: 'main',
      label: SYNTH_TEMPLATE_REPO + ':main',
    });
    expect(await destFromTemplateStamp.resolveDestinationVersion!()).toEqual({ ref: `branch:${SYNTH_TEMPLATE_REPO}:main`, branchRef: 'refs/heads/main', rawOid: DEST_SHA, version: VER_B });

    const destMissing = apiDeps(client({}), { client: client({}), branch: 'main', label: SYNTH_TEMPLATE_REPO + ':main' });
    expect(await destMissing.resolveDestinationVersion!()).toBeNull();
    const destEmptyRepo = apiDeps(client({}), {
      client: client({
        'repos/{repo}/git/ref/heads/main': () => { throw Object.assign(new Error('Git Repository is empty.'), { status: 409 }); },
      }),
      branch: 'main',
      label: SYNTH_TEMPLATE_REPO + ':main',
    });
    expect(await destEmptyRepo.resolveDestinationVersion!()).toBeNull();

    const destUnparseable = apiDeps(client({}), {
      client: client({
        'repos/{repo}/git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: DEST_SHA } },
        ['repos/{repo}/git/commits/' + DEST_SHA]: { message: 'untracked commit' },
        ['repos/{repo}/contents/README.md?ref=' + DEST_SHA]: { encoding: 'base64', content: Buffer.from('# no stamp\n').toString('base64') },
      }),
      branch: 'main',
      label: SYNTH_TEMPLATE_REPO + ':main',
    });
    await expect(destUnparseable.resolveDestinationVersion!()).rejects.toThrow('Cannot read published gbrain version');

    // Conflicting commit subject vs published manifest/stamp fails closed for BOTH destinations
    const destConflictPlugin = apiDeps(client({}), {
      client: client({
        'repos/{repo}/git/ref/heads/codex-plugin': { ref: 'refs/heads/codex-plugin', object: { type: 'commit', sha: DEST_SHA } },
        ['repos/{repo}/git/commits/' + DEST_SHA]: { message: 'gbrain v' + VER_C + ' codex/claude plugin dist' },
        ['repos/{repo}/contents/.codex-plugin/plugin.json?ref=' + DEST_SHA]: { encoding: 'base64', content: Buffer.from(JSON.stringify({ version: VER_B })).toString('base64') },
      }),
      branch: 'codex-plugin',
      label: 'codex-plugin',
    });
    await expect(destConflictPlugin.resolveDestinationVersion!()).rejects.toThrow('Conflicting versions');

    const destConflictTemplate = apiDeps(client({}), {
      client: client({
        'repos/{repo}/git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: DEST_SHA } },
        ['repos/{repo}/git/commits/' + DEST_SHA]: { message: 'gbrain v' + VER_C + ' template (tree deadbeef)' },
        ['repos/{repo}/contents/README.md?ref=' + DEST_SHA]: { encoding: 'base64', content: Buffer.from('# tpl\n<!-- gbrain-template-stamp: ' + VER_B + ' -->\n').toString('base64') },
      }),
      branch: 'main',
      label: SYNTH_TEMPLATE_REPO + ':main',
    });
    await expect(destConflictTemplate.resolveDestinationVersion!()).rejects.toThrow('Conflicting versions');

    // withRateLimitRetry retries secondary-rate-limit 403s and never retries permission 403s
    let rlCalls = 0;
    const rlClient = withRateLimitRetry({
      async request<T>(): Promise<T> {
        rlCalls++;
        if (rlCalls < 3) throw Object.assign(new Error('API secondary rate limit exceeded'), { status: 403 });
        return { ok: true } as T;
      },
    }, async () => {});
    expect(await rlClient.request<{ ok: boolean }>('GET', 'repos/{repo}/git/ref/tags/stable')).toEqual({ ok: true });
    expect(rlCalls).toBe(3);

    let permCalls = 0;
    const permClient = withRateLimitRetry({
      async request<T>(): Promise<T> {
        permCalls++;
        throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
      },
    }, async () => {});
    await expect(permClient.request('GET', 'repos/{repo}/git/ref/tags/stable')).rejects.toThrow('Resource not accessible');
    expect(permCalls).toBe(1);

    // selectDestToken isolates cross-repo PAT in REST mode and fails closed when env var is empty
    expect(selectDestToken('ghs_primary', 'TEMPLATE_REPO_PAT', 'tpl:main', { TEMPLATE_REPO_PAT: 'pat_dest' })).toBe('pat_dest');
    expect(selectDestToken(undefined, 'TEMPLATE_REPO_PAT', 'tpl:main', { TEMPLATE_REPO_PAT: 'pat_dest' })).toBe('');
    expect(() => selectDestToken('ghs_primary', 'TEMPLATE_REPO_PAT', 'tpl:main', {})).toThrow('Environment variable TEMPLATE_REPO_PAT is empty');
    expect(selectDestToken('ghs_primary', undefined, 'codex-plugin', {})).toBe('ghs_primary');
  });

  test('CLI rejects invalid arguments with exit 2 and writes skip summary cleanly', () => {
    const bad = spawnSync(process.execPath, [join(ROOT, 'scripts/release-pointer-guard.ts'), '--version', 'v0.60.901.0', '--sha', SHA_A, '--pointer', 'latest-stable'], { encoding: 'utf8' });
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain('Usage: bun scripts/release-pointer-guard.ts');

    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-l3-cli-'));
    try {
      const binDir = join(tmp, 'bin');
      const stateFile = join(tmp, 'state.json');
      const ghLog = join(tmp, 'gh.jsonl');
      const gitLog = join(tmp, 'git.jsonl');
      const outFile = join(tmp, 'out.txt');
      const sumFile = join(tmp, 'summary.md');
      writeFileSync(ghLog, '');
      writeFileSync(gitLog, '');
      writeFileSync(outFile, '');
      writeFileSync(sumFile, '');
      writeStubs(binDir);
      writeFileSync(stateFile, JSON.stringify({
        releases: {},
        workflowRuns: {},
        commits: { [SHA_A]: { firstParent: SHA_C, version: VER_A }, [SHA_B]: { firstParent: SHA_A, version: VER_B }, [SHA_C]: { firstParent: null, version: VER_C } },
        remoteRefs: {
          stable: { sha: SHA_C, version: VER_C, annotated: true },
          latestStable: { sha: SHA_B, version: VER_B, annotated: false },
          templateMain: null,
          codexPlugin: null,
        },
      }));
      const res = spawnSync(
        process.execPath,
        [join(ROOT, 'scripts/release-pointer-guard.ts'), '--version', VER_A, '--sha', SHA_A, '--pointer', 'codex-plugin', '--repo', SYNTH_REPO, '--output', outFile, '--summary', sumFile],
        {
          encoding: 'utf8',
          env: {
            PATH: binDir + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
            L3_STATE_FILE: stateFile,
            L3_GH_LOG: ghLog,
            L3_GIT_LOG: gitLog,
            L3_REAL_GIT: REAL_GIT,
          },
        },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(parseGithubOutput(outFile)).toEqual({ advance: 'false', mode: 'skip', current_version: VER_B, current_ref: 'latest-stable' });
      expect(readFileSync(sumFile, 'utf8')).toContain('skip codex-plugin for ' + VER_A);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('release.yml wires scripts/release-pointer-guard.ts cleanly on all 3 moving pointers with valid docs anchors and untouched soak gating', () => {
    const adv = findStep('release', s => s.name === 'Advance latest-stable to this release commit')!;
    expect(adv.env?.GH_TOKEN).toBe('${{ github.token }}');
    expect(adv.env?.RELEASE_VERSION).toBe('${{ needs.version.outputs.version }}');
    expect(adv.env?.RELEASE_SHA).toBe('${{ needs.ci-gate.outputs.sha }}');
    expect(adv.run).toContain('bun scripts/release-pointer-guard.ts');
    expect(adv.run).toContain('--dest-branch "codex-plugin"');
    expect(adv.run).toContain('git push --force-with-lease="$lease_arg" origin "${RELEASE_SHA}:refs/tags/latest-stable"');
    expect(adv.run).not.toContain('+${RELEASE_SHA}:refs/tags/latest-stable');
    expect(adv.run).not.toContain('${{');

    const tplPtr = findStep('publish-template', s => s.id === 'pointer-gate')!;
    expect(tplPtr.if).toBe("steps.gate.outputs.publish == 'true'");
    expect(tplPtr.env?.GH_TOKEN).toBe('${{ github.token }}');
    expect(tplPtr.run).toContain('bun scripts/release-pointer-guard.ts');
    expect(tplPtr.run).toContain('--dest-repo "$TEMPLATE_REPO"');
    expect(tplPtr.run).toContain('--dest-branch "main"');
    expect(tplPtr.run).toContain('--dest-token-env "TEMPLATE_REPO_PAT"');
    expect(tplPtr.run).not.toContain('${{');
    const tplSteps = WF.jobs['publish-template']!.steps;
    const tplPtrIdx = tplSteps.findIndex(s => s.id === 'pointer-gate');
    for (const s of tplSteps.slice(tplPtrIdx + 1)) {
      expect(s.if).toBe("steps.gate.outputs.publish == 'true' && steps.pointer-gate.outputs.advance == 'true'");
    }

    const codexPtr = findStep('publish-codex-plugin', s => s.id === 'pointer-gate')!;
    expect(codexPtr.env?.GH_TOKEN).toBe('${{ github.token }}');
    expect(codexPtr.run).toContain('bun scripts/release-pointer-guard.ts');
    expect(codexPtr.run).toContain('--dest-branch "codex-plugin"');
    expect(codexPtr.run).not.toContain('${{');
    const tplPush = findStep('publish-template', s => s.name === 'Force-push the template repo')!;
    expect(tplPush.env?.EXPECTED_REF_STATE).toBe('${{ steps.pointer-gate.outputs.expected_ref_state }}');
    expect(tplPush.env?.EXPECTED_REF_OID).toBe('${{ steps.pointer-gate.outputs.expected_ref_oid }}');
    expect(tplPush.run).toContain('git push --force-with-lease="$LEASE_ARG"');
    expect(tplPush.run).not.toContain('git push --force ');

    const codexSteps = WF.jobs['publish-codex-plugin']!.steps;
    const codexPtrIdx = codexSteps.findIndex(s => s.id === 'pointer-gate');
    for (const s of codexSteps.slice(codexPtrIdx + 1)) {
      expect(s.if).toBe("steps.pointer-gate.outputs.advance == 'true'");
    }
    const codexPush = findStep('publish-codex-plugin', s => s.name === 'Force-push the codex-plugin branch')!;
    expect(codexPush.env?.EXPECTED_REF_STATE).toBe('${{ steps.pointer-gate.outputs.expected_ref_state }}');
    expect(codexPush.env?.EXPECTED_REF_OID).toBe('${{ steps.pointer-gate.outputs.expected_ref_oid }}');
    expect(codexPush.run).toContain('push --force-with-lease="$LEASE_ARG"');
    expect(codexPush.run).not.toContain('push --force ');

    // soak job gating remains untouched (stable-channel soak policy unchanged)
    expect(WF.jobs.soak!.if).toBe("needs.version.outputs.exists == 'false' && needs.ci-gate.outputs.publish == 'true' && !inputs.dry_run");

    // Every docs/*.md#anchor cited by scripts/release-pointer-guard.ts resolves
    const guardSrc = readFileSync(join(ROOT, 'scripts/release-pointer-guard.ts'), 'utf8');
    const refs = [...guardSrc.matchAll(/(docs\/[\w./-]+\.md)#([\w-]+)/g)];
    expect(refs.length).toBeGreaterThan(0);
    const slug = (h: string) => h.trim().toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-');
    for (const [, doc, anchor] of refs) {
      const headings = new Set(readFileSync(join(ROOT, doc!), 'utf8').split('\n').filter(l => /^#{1,6} /.test(l)).map(l => slug(l.replace(/^#+ /, ''))));
      expect(headings.has(anchor!)).toBe(true);
    }
  });
});

