/**
 * Shootout cell leases (eval/runner/shootout-cell.ts). Keyless: the VM runner
 * is a fake that writes what a pulled VM ledger would contain; no VM starts.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeLedgers, ledgerStatus } from '../../eval/runner/budget-ledger.ts';
import { Campaign, runRemote, ubiRunner, vcpuOf, type CampaignManifest } from '../../eval/runner/shootout-cell.ts';
import { freePort } from '../../eval/runner/lifecycle/slice.ts';

const ROOT = resolve(import.meta.dir, '../..');
const tmp = mkdtempSync(join(tmpdir(), 'shootout-cell-'));
afterAll(() => { closeLedgers(); rmSync(tmp, { recursive: true, force: true }); });
let n = 0;

function campaign(over: Partial<CampaignManifest> = {}, leases: number[] = [4, 4, 4]) {
  const dir = join(tmp, `c${++n}`);
  mkdirSync(dir, { recursive: true });
  const manifest: CampaignManifest = { kind: 'oss-shootout-campaign', schema_version: 1, campaign_id: `test-${n}`, cap_usd: 10, ledger: join(dir, 'campaign.sqlite'),
    cells: leases.map((usd, i) => ({ id: `cell-${i}`, system: 'fake', benchmark: 'fixture', config: 'common', lease_usd: usd, command: 'true' })), ...over };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return { dir, manifestPath: join(dir, 'manifest.json'), state: join(dir, 'state') };
}

/** What the VM would leave behind: its own lease ledger with some spend. */
function vmSpends(c: Campaign, usd: number) {
  return async (argv: string[]) => {
    const l = c.leases().find(x => x.status === 'launched')!;
    expect(argv.join(' ')).toContain(l.lease_id);
    const lease = BudgetRun.openLease({ runId: l.lease_id, leaseUsd: l.usd, ledgerPath: join(c.resultsDir(l), 'lease.sqlite') });
    if (usd > 0) lease.settle(lease.reserve(usd, 'vm spend'), { usd });
    closeLedgers();
    return 0;
  };
}

describe('campaign leases', () => {
  beforeEach(() => closeLedgers());
  test('the manifest is validated before anything is reserved', () => {
    const { manifestPath, state } = campaign({ cells: [{ id: 'a', system: 'x', benchmark: 'b', config: 'c', lease_usd: 0, command: '' }, { id: 'a', system: 'x', benchmark: 'b', config: 'c', lease_usd: 1, command: 'true' }] });
    expect(() => new Campaign(manifestPath, state)).toThrow(/lease_usd must be positive.*command is required.*duplicate cell a/);
  });

  test('reserve, launch, settle: the host lease settles to the VM ledger total and frees the rest', async () => {
    const { manifestPath, state } = campaign();
    const c = new Campaign(manifestPath, state);
    c.init();
    const l = c.reserve('cell-0');
    expect(c.status().committed_usd).toBe(4);
    const settled = await c.launch('cell-0', vmSpends(c, 1.25));
    expect(settled).toMatchObject({ status: 'settled', actual_usd: 1.25 });
    expect(c.status()).toMatchObject({ committed_usd: 1.25, remaining_usd: 8.75 });
    expect(() => c.settle(l.lease_id)).toThrow(/already settled/);
  });

  test('a cell cannot hold two leases, a launched lease is never launched again, and a lost VM keeps its reservation', async () => {
    const { manifestPath, state } = campaign();
    const c = new Campaign(manifestPath, state);
    c.init();
    const l = c.reserve('cell-1');
    expect(() => c.reserve('cell-1')).toThrow(/already holds lease/);
    await expect(c.launch('cell-1', async () => { throw new Error('ssh dropped'); })).rejects.toThrow(/ssh dropped/);
    expect(c.lease(l.lease_id).status).toBe('launched');
    await expect(c.launch('cell-1', vmSpends(c, 0))).rejects.toThrow(/already launched; a lease is used once/);
    expect(() => c.settle(l.lease_id)).toThrow(/keeps its full reservation/);
    expect(c.status().committed_usd).toBe(4);
    c.abandon(l.lease_id, 'VM lost after launch');
    expect(c.status().committed_usd).toBe(4);
    const retry = c.reserve('cell-1');
    expect(retry.attempt).toBe(2);
    expect(c.status().committed_usd).toBe(8);
  });

  test('a launch that died before the cell command closes at $0 only with a log that proves it', async () => {
    const { manifestPath, state } = campaign();
    const c = new Campaign(manifestPath, state);
    c.init();
    const l = c.reserve('cell-1');
    expect(() => c.abandon(l.lease_id, 'x', { log: '/dev/null' })).toThrow(/never launched/);
    await c.launch('cell-1', async () => 1);
    const ran = join(state, 'ran.log'), unstarted = join(state, 'sync.log');
    writeFileSync(ran, 'ubi-runner: ready: vm\nubi-runner: running on vm: bun eval/runner/shootout-cell.ts remote\n');
    writeFileSync(unstarted, 'ubi-runner: ready: vm\ntar: .git/objects: file changed as we read it\nubi-runner: destroyed vm\n');
    expect(() => c.abandon(l.lease_id, 'sync failed', { log: ran })).toThrow(/reached the cell command/);
    const closed = c.abandon(l.lease_id, 'sync failed', { log: unstarted });
    expect([closed.status, closed.actual_usd]).toEqual(['abandoned', 0]);
    expect(c.status().committed_usd).toBe(0);
    expect(readFileSync(join(state, 'evidence', `${l.lease_id}.log`), 'utf8')).toContain('file changed');
  });

  test('leases cannot pass the campaign cap, and a restarted host cannot replay one', () => {
    const { manifestPath, state } = campaign({}, [4, 4, 4]);
    const c = new Campaign(manifestPath, state);
    c.init();
    c.reserve('cell-0'); c.reserve('cell-1');
    expect(() => c.reserve('cell-2')).toThrow(/over its \$10\.00 budget/);
    closeLedgers();
    const again = new Campaign(manifestPath, state);
    expect(again.init().run_id).toBe(c.status().run_id);
    expect(() => again.reserve('cell-0')).toThrow(/already holds lease/);
    expect(again.status().committed_usd).toBe(8);
  });

  test('concurrent reserve processes cannot overspend the campaign cap', async () => {
    const leases = Array.from({ length: 12 }, () => 1);
    const { manifestPath, state } = campaign({ cap_usd: 5 }, leases);
    new Campaign(manifestPath, state).init();
    closeLedgers();
    const procs = leases.map((_, i) => Bun.spawn([process.execPath, 'eval/runner/shootout-cell.ts', 'reserve', '--campaign', manifestPath, '--state', state, '--cell', `cell-${i}`], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }));
    const codes = await Promise.all(procs.map(p => p.exited));
    expect(codes.filter(x => x === 0)).toHaveLength(5);
    const s = new Campaign(manifestPath, state).status();
    expect(s.committed_usd).toBe(5);
    expect(s.leases).toHaveLength(5);
  }, 60_000);

  test('a pulled ledger for another lease or another amount is refused', async () => {
    const { manifestPath, state } = campaign();
    const c = new Campaign(manifestPath, state);
    c.init();
    const l = c.reserve('cell-0');
    await c.launch('cell-0', async () => {
      mkdirSync(c.resultsDir(l), { recursive: true });
      writeFileSync(join(c.resultsDir(l), 'lease-summary.json'), JSON.stringify({ run_id: 'someone-else', lease_usd: 4, committed_usd: 0.1, requests: 1 }));
      return 0;
    }).catch(e => expect(String(e)).toMatch(/not cell-0/));
    expect(c.lease(l.lease_id).status).toBe('finished');
    writeFileSync(join(c.resultsDir(l), 'lease-summary.json'), JSON.stringify({ run_id: l.lease_id, lease_usd: 9, committed_usd: 0.1, requests: 1 }));
    expect(() => c.settle(l.lease_id)).toThrow(/host reserved \$4/);
  });

  test('launch argv runs the cell remotely through ubi-runner and pulls its output', () => {
    const { manifestPath, state } = campaign({ cells: [{ id: 'xf-locomo', system: 'ext-extract-first', benchmark: 'locomo', config: 'common', lease_usd: 2, command: 'echo hi', vm: { size: 'standard-4' }, pass: ['OPENAI_API_KEY'] }] });
    const c = new Campaign(manifestPath, state);
    c.init();
    const l = c.reserve('xf-locomo');
    const argv = c.launchArgv(l);
    expect(argv.slice(0, 7)).toEqual(['bash', expect.stringContaining('ubi-runner.sh'), 'run', '-s', 'standard-4', '-l', 'eu-central-h1']);
    expect(argv).toContain('--pass');
    expect(argv.join(' ')).not.toMatch(/sk-|placeholder/);
    expect(argv[argv.indexOf('--pull') + 1]).toBe(`work/gbrain-evals/eval/reports/shootout/xf-locomo/${l.lease_id}:${join(state, 'results', 'xf-locomo')}`);
    const payload = JSON.parse(Buffer.from(argv.at(-1)!.split('--cell-b64 ')[1], 'base64').toString('utf8'));
    expect(payload).toEqual({ lease_id: l.lease_id, lease_usd: 2, max_output_tokens: null, command: 'echo hi', out: `eval/reports/shootout/xf-locomo/${l.lease_id}` });
  });

  test('a sealed cell tells the remote side, so the proxy traces go to the custody root; other cells carry no flag', () => {
    const { manifestPath, state } = campaign({ cells: [{ id: 'xf-sealed', system: 'ext-extract-first', benchmark: 'locomo', config: 'common', lease_usd: 2, command: 'echo hi', sealed: true }] });
    const c = new Campaign(manifestPath, state);
    c.init();
    const argv = c.launchArgv(c.reserve('xf-sealed'));
    expect(JSON.parse(Buffer.from(argv.at(-1)!.split('--cell-b64 ')[1], 'base64').toString('utf8')).sealed).toBe(true);
  });

  test('cells omitting vm.size default to standard-4 (4 vCPUs), and ubiRunner forces UBI_GC_HOURS=0 so long waves keep their TTL', async () => {
    const cell = { id: 'default-vm', system: 'ext-extract-first', benchmark: 'locomo', config: 'common', lease_usd: 2, command: 'echo hi' };
    const { manifestPath, state } = campaign({ cells: [cell] });
    const c = new Campaign(manifestPath, state);
    c.init();
    const l = c.reserve('default-vm');
    const argv = c.launchArgv(l);
    expect(argv.slice(0, 5)).toEqual(['bash', expect.stringContaining('ubi-runner.sh'), 'run', '-s', 'standard-4']);
    expect(vcpuOf(cell)).toBe(4);
    const out = join(tmp, 'ubi-gc-env.txt');
    const saved = process.env.UBI_GC_HOURS;
    delete process.env.UBI_GC_HOURS;
    try {
      const ctx = { cell, lease: l, resultsDir: c.resultsDir(l), remoteOut: '', runner: '', vm: null, timeoutMs: null, pullEveryMs: null };
      const cmd = 'printf "%s" "${UBI_GC_HOURS:-unset}" > "$1"';
      const code = await ubiRunner()(['bash', '-c', cmd, '_', out], ctx);
      expect([code, readFileSync(out, 'utf8')]).toEqual([0, '0']);
      process.env.UBI_GC_HOURS = '6';
      const code2 = await ubiRunner()(['bash', '-c', cmd, '_', out], ctx);
      expect([code2, readFileSync(out, 'utf8')]).toEqual([0, '0']);
    } finally {
      if (saved === undefined) delete process.env.UBI_GC_HOURS; else process.env.UBI_GC_HOURS = saved;
    }
  });
});

describe('cell files and parameters', () => {
  test('a setup command becomes the --setup script, placeholders fill from parameters, and an unknown parameter is refused', () => {
    const dir = join(tmp, `files-${++n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cells.json'), JSON.stringify({ kind: 'oss-shootout-cells', schema_version: 1, system: 'ext-extract-first', config: 'common', cells: [
      { id: 'xf-lme', lease_usd: 10, lease_scale: { param: 'n', base: 100 }, command: 'run --limit {{n}}', setup_command: 'bash eval/systems/bootstrap.sh setup --system ext-extract-first' },
      { id: 'xf-off', lease_usd: 5, when: 'extra', command: 'x' }] }));
    writeFileSync(join(dir, 'campaign.json'), JSON.stringify({ kind: 'oss-shootout-campaign', schema_version: 1, campaign_id: `files-${n}`, cap_usd: 10, ledger: join(dir, 'l.sqlite'), parameters: { n: 50, extra: false }, cells_from: ['cells.json'], cells: [] }));
    const c = new Campaign(join(dir, 'campaign.json'), join(dir, 'state'));
    expect(c.manifest.cells.map(x => [x.id, x.system, x.lease_usd, x.command])).toEqual([['xf-lme', 'ext-extract-first', 5, 'run --limit 50']]);
    c.init();
    const argv = c.launchArgv(c.reserve('xf-lme'));
    const script = argv[argv.indexOf('--setup') + 1];
    expect(readFileSync(script, 'utf8')).toBe('set -euo pipefail\nbash eval/systems/bootstrap.sh setup --system ext-extract-first\n');
    writeFileSync(join(dir, 'campaign.json'), JSON.stringify({ kind: 'oss-shootout-campaign', schema_version: 1, campaign_id: 'x', cap_usd: 10, ledger: join(dir, 'l2.sqlite'), parameters: {}, cells_from: ['cells.json'], cells: [] }));
    expect(() => new Campaign(join(dir, 'campaign.json'), join(dir, 'state2'))).toThrow(/unknown parameter/);
  });
});

describe('remote cell', () => {
  test('starts a strict lease proxy (cell token, no local trust), hands the cell dummy keys, the token and proxy URLs, and writes the lease summary', async () => {
    const out = join(tmp, 'remote-out');
    const port = await freePort(0);
    const prev = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'placeholder-real-key';
    try {
      const code = await runRemote({ lease_id: 'remote-lease-1', lease_usd: 0.5, max_output_tokens: 64000, out, command: `if [ "$OPENAI_API_KEY" = dummy-key-the-proxy-replaces ]; then k=dummy; else k=NOT-DUMMY; fi; echo "$k $OPENAI_BASE_URL" > "$SHOOTOUT_OUT/seen.txt"; curl -sf "$SHOOTOUT_PROXY/__proxy/status" > "$SHOOTOUT_OUT/status.json"; printf %s "$SHOOTOUT_CELL_TOKEN" > "$SHOOTOUT_OUT/token.txt"; curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "$SHOOTOUT_PROXY/cell/openai/v1/chat/completions" > "$SHOOTOUT_OUT/local-no-token.txt"` }, { port });
      expect(code).toBe(0);
    } finally { if (prev === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prev; }
    expect(readFileSync(join(out, 'seen.txt'), 'utf8').trim()).toBe(`dummy http://127.0.0.1:${port}/cell/openai/v1`);
    expect(JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'))).toMatchObject({ mode: 'lease', run_id: 'remote-lease-1', lease_usd: 0.5, max_output_tokens: 64000, cell_token: true, trust_local: false });
    expect(readFileSync(join(out, 'token.txt'), 'utf8')).toMatch(/^[0-9a-f-]{36}$/);
    expect(readFileSync(join(out, 'local-no-token.txt'), 'utf8')).toBe('401');
    expect(JSON.parse(readFileSync(join(out, 'lease-summary.json'), 'utf8'))).toMatchObject({ run_id: 'remote-lease-1', lease_usd: 0.5, committed_usd: 0, requests: 0, max_output_tokens: 64000, cell_exit_code: 0 });
    closeLedgers();
    expect(ledgerStatus({ ledgerPath: join(out, 'lease.sqlite'), runId: 'remote-lease-1' }).run!.budget_usd).toBe(0.5);
  }, 30_000);

  test('scrubs all Gemini credential aliases and deletes BG1_GEMINI_API_KEY for standard cells, and deletes all four when gemini_key_env is set', async () => {
    const saved = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
      BG1_GEMINI_API_KEY: process.env.BG1_GEMINI_API_KEY,
    };
    process.env.GEMINI_API_KEY = 'placeholder-real-gemini-key';
    process.env.GOOGLE_API_KEY = 'placeholder-real-google-key';
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'placeholder-real-genai-key';
    process.env.BG1_GEMINI_API_KEY = 'placeholder-real-bg1-key';
    try {
      const outA = join(tmp, 'remote-gemini-std');
      const portA = await freePort(0);
      const codeA = await runRemote({
        lease_id: 'remote-gemini-std', lease_usd: 0.5, max_output_tokens: 64000, out: outA,
        command: 'echo "gem=${GEMINI_API_KEY:-UNSET} goog=${GOOGLE_API_KEY:-UNSET} genai=${GOOGLE_GENERATIVE_AI_API_KEY:-UNSET} bg1=${BG1_GEMINI_API_KEY:-UNSET} url=${GEMINI_OPENAI_BASE_URL:-UNSET}" > "$SHOOTOUT_OUT/seen.txt"',
      }, { port: portA });
      expect(codeA).toBe(0);
      expect(readFileSync(join(outA, 'seen.txt'), 'utf8').trim()).toBe(
        `gem=dummy-key-the-proxy-replaces goog=dummy-key-the-proxy-replaces genai=dummy-key-the-proxy-replaces bg1=UNSET url=http://127.0.0.1:${portA}/cell/gemini/v1beta/openai`,
      );

      const outB = join(tmp, 'remote-gemini-bg1');
      const portB = await freePort(0);
      const codeB = await runRemote({
        lease_id: 'remote-gemini-bg1', lease_usd: 0.5, max_output_tokens: 64000, out: outB, gemini_key_env: 'BG1_GEMINI_API_KEY',
        command: 'echo "gem=${GEMINI_API_KEY:-UNSET} goog=${GOOGLE_API_KEY:-UNSET} genai=${GOOGLE_GENERATIVE_AI_API_KEY:-UNSET} bg1=${BG1_GEMINI_API_KEY:-UNSET}" > "$SHOOTOUT_OUT/seen.txt"',
      }, { port: portB });
      expect(codeB).toBe(0);
      expect(readFileSync(join(outB, 'seen.txt'), 'utf8').trim()).toBe('gem=UNSET goog=UNSET genai=UNSET bg1=UNSET');
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    closeLedgers();
  }, 30_000);
});

describe('campaigns in one paid window', () => {
  beforeEach(() => closeLedgers());

  // Value: protects=a paid window's cap holds across every campaign written for it, so a fresh campaign can't reserve the window's money again; fails_when=each campaign reserves against a ledger of its own at its own cap, blind to what the window's other campaigns hold or settled; why_new=#652 round-1 note on pilot.ts:226 and shootout-cell.ts:1138; seam=shootout-cell.ts Campaign init, run and reserve with paid_window; no_claim=the re-read, labelling and mint commands, which keep ledgers of their own
  test('settled spend in another campaign of the window plus a new lease over the window cap refuses before the launcher runs', async () => {
    const ledger = join(tmp, 'window-test.sqlite');
    const paid_window = { unit: 'test-window', cap_usd: 10 };
    const first = campaign({ cap_usd: 8, ledger, paid_window }, [8]);
    const queued = campaign({ cap_usd: 5, ledger, paid_window }, [5]);
    const a = new Campaign(first.manifestPath, first.state), b = new Campaign(queued.manifestPath, queued.state);
    a.init(); b.init();
    a.reserve('cell-0');
    expect(await a.launch('cell-0', vmSpends(a, 7))).toMatchObject({ status: 'settled', actual_usd: 7 });
    let launched = 0;
    expect(() => b.reserve('cell-0')).toThrow(/would take the program to \$12\.0000, over its \$10\.00 cap/);
    await expect(b.launch('cell-0', async () => { launched++; return 0; })).rejects.toThrow(/has no reserved lease/);
    const fresh = campaign({ cap_usd: 5, ledger, paid_window }, [5]);
    expect(() => new Campaign(fresh.manifestPath, fresh.state).init()).toThrow(/exceeds the \$3\.00 left of the \$10\.00 program cap/);
    expect(launched).toBe(0);
    expect(b.status().committed_usd).toBe(0);
  });

  test('a paid window must name its unit and cover the campaign cap', () => {
    const { manifestPath, state } = campaign({ cap_usd: 10, paid_window: { unit: 'test-window', cap_usd: 5 } });
    expect(() => new Campaign(manifestPath, state)).toThrow(/paid_window must name the granted unit/);
  });

  test('a window name already used for another grant refuses at init', () => {
    const ledger = join(tmp, 'window-reused.sqlite');
    const first = campaign({ cap_usd: 5, ledger, paid_window: { unit: 'reused-window', cap_usd: 10 } }, [5]);
    const later = campaign({ cap_usd: 5, ledger, paid_window: { unit: 'reused-window', cap_usd: 20 } }, [5]);
    new Campaign(first.manifestPath, first.state).init();
    expect(() => new Campaign(later.manifestPath, later.state).init()).toThrow(/already holds a \$10\.00 cap.*used for one grant only/);
  });
});
