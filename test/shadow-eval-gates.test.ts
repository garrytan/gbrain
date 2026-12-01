/**
 * The eval gates half of swap criterion 10 (src/shadow/eval-gates.ts, drill-status.ts; docs/designs/RUST_ENGINE.md "Eval gates").
 *
 * Authoring gate (docs/TESTING.md): (1) protects the swap: criterion 10 passes only for a FINAL gbrain-evals file, all of
 * E1 to E3 PASS, from the build that started the evidence epoch, on the epoch's exact addon and this host's target.
 * (2) Fails when a PROVISIONAL, NOT_RUN, FAIL, malformed, unpinned or altered file passes, when a file for another
 * platform passes (FINAL linux-x64-glibc all PASS on a darwin-arm64 host), when the commit or addon sha may differ from the
 * epoch's, when status or the swap touches the network, or when a failed fetch replaces a good cache. (3) Nothing else
 * covers the criterion's producer: readiness tests hand-write the two booleans. (4) Real files under a temporary
 * directory and the real readiness evaluator; the fetch takes a fake `fetch` (no network).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { buildDrillStatus } from '../src/shadow/drill-status.ts';
import { cachePaths, evalGatesPath, evalGatesUrl, fetchEvalGates, readEvalGatesVerdict } from '../src/shadow/eval-gates.ts';
import { pinDir } from '../src/shadow/eval-gates.ts';
import { shadowStatusDocument } from '../src/shadow/status-document.ts';
import {
  ADDON_SHA, BUILD, COMMIT, EVALS_COMMIT, EVALS_REF, evalPath, evalUrl, gatesObject, OTHER_ADDON_SHA, OTHER_COMMIT, passGate, pinFor, sha256, TAG, TARGET, writeCache, writeEpoch,
  writeStoreFiles,
} from './helpers/shadow-drill-fixtures.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function shadow(opts: Parameters<typeof writeEpoch>[1] = {}): { dir: string; epoch: ReturnType<typeof writeEpoch> } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-evalgates-'));
  dirs.push(dir);
  writeStoreFiles(dir);
  return { dir, epoch: writeEpoch(dir, opts) };
}
const row10 = (reason: string | null, passed: boolean) => evaluateReadiness({ drills: { backup_restore_passed: true, eval_gates_e1_e3: passed, ...(reason ? { eval_gates_reason: reason } : {}) } } as ShadowStatus).criteria.find(c => c.n === 10)!;

/** Writes the cache for `patch`ed file and pin, then returns the verdict and the readiness row built from the real status. */
function judge(patch: (f: Record<string, unknown>) => void, opts: { epoch?: Parameters<typeof writeEpoch>[1]; host?: string | null; pin?: (p: Record<string, unknown>) => void } = {}) {
  const { dir, epoch } = shadow(opts.epoch);
  const text = JSON.stringify(gatesObject(patch));
  writeCache(dir, text, pinFor(text, opts.pin));
  const verdict = readEvalGatesVerdict(dir, epoch, opts.host === undefined ? TARGET : opts.host);
  const doc = { drills: buildDrillStatus(dir, epoch, opts.host === undefined ? TARGET : opts.host).drills } as ShadowStatus;
  const row = evaluateReadiness({ ...doc, drills: { ...doc.drills, backup_restore_passed: true } }).criteria.find(c => c.n === 10)!;
  return { verdict, row };
}

describe('eval gates verdict', () => {
  test('a FINAL file, all PASS, from the epoch-starting build and addon on this target passes', () => {
    const { verdict, row } = judge(() => undefined);
    expect(verdict).toEqual({ passed: true, reason: null });
    expect(row.state).toBe('pass');
  });

  test('a FINAL linux-x64-glibc all-PASS file on a darwin-arm64 host is NOT READY and names both targets', () => {
    const { verdict, row } = judge(() => undefined, { host: 'darwin-arm64' });
    expect(verdict.passed).toBe(false);
    expect(verdict.reason).toStartWith('eval_gates_target_mismatch');
    expect(verdict.reason).toContain('linux-x64-glibc');
    expect(verdict.reason).toContain('darwin-arm64');
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('eval_gates_target_mismatch');
  });

  test.each([
    ['a PROVISIONAL file (no tag)', (f: Record<string, unknown>) => { f.status = 'PROVISIONAL'; f.gbrain_tag = null; }, 'eval_gates_provisional'],
    ['a PROVISIONAL status on a tagged file', (f: Record<string, unknown>) => { f.status = 'PROVISIONAL'; }, 'eval_gates_provisional'],
    ['a release candidate tag marked FINAL', (f: Record<string, unknown>) => { f.gbrain_tag = 'v0.60.764.0-rc.1'; }, 'eval_gates_provisional'],
    ['another build\'s commit', (f: Record<string, unknown>) => { f.gbrain_commit = OTHER_COMMIT; }, 'eval_gates_pin_mismatch'],
    ['another addon file', (f: Record<string, unknown>) => { f.rust_addon_sha256 = OTHER_ADDON_SHA; }, 'eval_gates_addon_mismatch'],
    ['another store format', (f: Record<string, unknown>) => { f.engine_format_version = '4'; }, 'eval_gates_format_mismatch'],
    ['E2 NOT_RUN', (f: Record<string, unknown>) => { (f.gates as Record<string, unknown>).E2 = { ...passGate(), verdict: 'NOT_RUN' }; }, 'eval_gates_not_run:E2'],
    ['E3 FAIL', (f: Record<string, unknown>) => { (f.gates as Record<string, unknown>).E3 = { ...passGate(), verdict: 'FAIL' }; }, 'eval_gates_failed:E3'],
    ['E1 with a verdict nobody defined', (f: Record<string, unknown>) => { (f.gates as Record<string, unknown>).E1 = { ...passGate(), verdict: 'MAYBE' }; }, 'eval_gates_unreadable'],
    ['a gate that is null', (f: Record<string, unknown>) => { (f.gates as Record<string, unknown>).E1 = null; }, 'eval_gates_unreadable'],
    ['a gate missing', (f: Record<string, unknown>) => { delete (f.gates as Record<string, unknown>).E3; }, 'eval_gates_unreadable'],
    ['a threshold that is a number', (f: Record<string, unknown>) => { (f.gates as Record<string, unknown>).E1 = { ...passGate(), threshold: 0.95 }; }, 'eval_gates_unreadable'],
    ['an unknown schema version', (f: Record<string, unknown>) => { f.schema_version = 2; }, 'eval_gates_unreadable'],
    ['a null commit', (f: Record<string, unknown>) => { f.gbrain_commit = null; }, 'eval_gates_unreadable'],
  ])('%s is NOT READY with its reason', (_name, patch, reason) => {
    const { verdict, row } = judge(patch);
    expect(verdict).toEqual({ passed: false, reason });
    expect(row.state).toBe('fail');
    expect(row.detail).toContain(reason);
  });

  test('another build\'s commit with a pin that agrees with the file is still refused: the epoch started on a different commit', () => {
    const { verdict } = judge(f => { f.gbrain_commit = OTHER_COMMIT; }, { pin: p => { p.gbrain_commit = OTHER_COMMIT; } });
    expect(verdict.reason).toBe('eval_gates_commit_mismatch');
  });

  test('the build that started the epoch is the one that counts, not the running CLI', () => {
    const { verdict } = judge(() => undefined, { epoch: { build: { ...BUILD, gbrain_commit: OTHER_COMMIT } } });
    expect(verdict.reason).toBe('eval_gates_commit_mismatch');
  });

  test('an epoch with no recorded build, or no epoch at all, is unknown and never a pass', () => {
    expect(judge(() => undefined, { epoch: { build: null } }).verdict.reason).toBe('eval_gates_build_unknown');
    const { dir } = shadow();
    const text = JSON.stringify(gatesObject());
    writeCache(dir, text, pinFor(text));
    expect(readEvalGatesVerdict(dir, null, TARGET).reason).toBe('eval_gates_build_unknown');
  });

  test('an epoch whose addon was unreadable never matches a file', () => {
    expect(judge(() => undefined, { epoch: { addon: 'unreadable' } }).verdict.reason).toBe('eval_gates_addon_mismatch');
    expect(judge(() => undefined, { epoch: { addon: null } }).verdict.reason).toBe('eval_gates_addon_mismatch');
  });

  test('a store with no readable FORMAT cannot match the file\'s format', () => {
    const { dir, epoch } = shadow();
    const text = JSON.stringify(gatesObject());
    writeCache(dir, text, pinFor(text));
    writeFileSync(join(dir, 'store', 'FORMAT'), 'not json');
    expect(readEvalGatesVerdict(dir, epoch, TARGET).reason).toBe('eval_gates_format_mismatch');
  });

  test('missing, unpinned, torn and altered caches fail closed with their reason', () => {
    const { dir, epoch } = shadow();
    expect(readEvalGatesVerdict(dir, epoch, TARGET).reason).toBe('eval_gates_missing');
    const text = JSON.stringify(gatesObject());
    writeCache(dir, text, pinFor(text));
    expect(readEvalGatesVerdict(dir, epoch, TARGET).passed).toBe(true);
    // The file changed after the pin named it (or a write was interrupted between the two files).
    writeFileSync(cachePaths(dir).file, text.replace('0.95', '0.99'));
    expect(readEvalGatesVerdict(dir, epoch, TARGET).reason).toBe('eval_gates_digest_mismatch');
    writeFileSync(cachePaths(dir).file, text);
    writeFileSync(cachePaths(dir).pin, '{"schema_version":1');
    expect(readEvalGatesVerdict(dir, epoch, TARGET).reason).toBe('eval_gates_unreadable');
    rmSync(cachePaths(dir).pin);
    expect(readEvalGatesVerdict(dir, epoch, TARGET).reason).toBe('eval_gates_missing');
  });

  test('a pin whose URL is not the commit-pinned raw path of the file it names is unreadable', () => {
    for (const url of [
      `https://example.test/${EVALS_COMMIT}.json`,
      `http://raw.githubusercontent.com/garrytan/gbrain-evals/${EVALS_REF}/eval/results/engine-bench/eval-gates/${TAG}/${EVALS_COMMIT}.json`,
      `https://raw.githubusercontent.com/garrytan/gbrain-evals/main/eval/results/engine-bench/eval-gates/${TAG}/${EVALS_COMMIT}.json`,
      `https://raw.githubusercontent.com/someone/gbrain-evals/${EVALS_REF}/eval/results/engine-bench/eval-gates/${TAG}/${EVALS_COMMIT}.json`,
    ]) {
      expect(judge(() => undefined, { pin: p => { p.url = url; } }).verdict.reason).toBe('eval_gates_pin_invalid: url');
    }
  });

  test.each([
    ['missing', (p: Record<string, unknown>) => { delete p.evals_ref; }],
    ['null', (p: Record<string, unknown>) => { p.evals_ref = null; }],
    ['a branch name', (p: Record<string, unknown>) => { p.evals_ref = 'main'; }],
    ['39 characters', (p: Record<string, unknown>) => { p.evals_ref = EVALS_REF.slice(1); }],
    ['uppercase hex', (p: Record<string, unknown>) => { p.evals_ref = EVALS_REF.toUpperCase().replace(/F/g, 'A'); }],
    ['a number', (p: Record<string, unknown>) => { p.evals_ref = 7; }],
  ])('a pin whose evals_ref is %s is invalid and NOT READY, naming the field', (_name, patch) => {
    // The URL still names the right file at EVALS_REF, so only the required field is wrong.
    const { verdict, row } = judge(() => undefined, { pin: patch });
    expect(verdict).toEqual({ passed: false, reason: 'eval_gates_pin_invalid: evals_ref' });
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('eval_gates_pin_invalid: evals_ref');
  });

  test('the raw URL is exactly the gbrain-evals contract: evals_ref in the ref, the filename stem is evals_commit', () => {
    expect(evalGatesPath(EVALS_COMMIT, TAG)).toBe(`eval/results/engine-bench/eval-gates/${TAG}/${EVALS_COMMIT}.json`);
    expect(evalGatesUrl(EVALS_REF, evalGatesPath(EVALS_COMMIT, TAG)))
      .toBe(`https://raw.githubusercontent.com/garrytan/gbrain-evals/${EVALS_REF}/eval/results/engine-bench/eval-gates/${TAG}/${EVALS_COMMIT}.json`);
    expect(evalGatesUrl('1'.repeat(40), 'eval/results/engine-bench/eval-gates/v0.60.764.0/2222222222222222222222222222222222222222.json'))
      .toBe('https://raw.githubusercontent.com/garrytan/gbrain-evals/1111111111111111111111111111111111111111/eval/results/engine-bench/eval-gates/v0.60.764.0/2222222222222222222222222222222222222222.json');
  });

  test.each([
    ['missing', (p: Record<string, unknown>) => { delete p.sha256; }],
    ['not hex', (p: Record<string, unknown>) => { p.sha256 = 'z'.repeat(64); }],
    ['too short', (p: Record<string, unknown>) => { p.sha256 = 'a'.repeat(63); }],
  ])('a pin whose sha256 is %s is invalid and NOT READY, naming the field', (_name, patch) => {
    expect(judge(() => undefined, { pin: patch }).verdict).toEqual({ passed: false, reason: 'eval_gates_pin_invalid: sha256' });
  });

  test('a pin sha256 that is not the file\'s is NOT READY with eval_gates_digest_mismatch, from the cache and from a fetch', async () => {
    const wrong = 'a'.repeat(64);
    const judged = judge(() => undefined, { pin: p => { p.sha256 = wrong; } });
    expect(judged.verdict).toEqual({ passed: false, reason: 'eval_gates_digest_mismatch' });
    expect(judged.row.detail).toContain('eval_gates_digest_mismatch');
    const { dir, epoch } = shadow();
    const text = JSON.stringify(gatesObject());
    const routes: Record<string, () => Response> = {
      [`https://github.com/garrytan/gbrain/releases/download/${TAG}/gbrain-eval-gates.pin.json`]: () => new Response(JSON.stringify(pinFor(text, p => { p.sha256 = wrong; }))),
      [evalUrl()]: () => new Response(text),
    };
    expect(await fetchEvalGates(dir, epoch, { fetch: ((async (u: string) => routes[u]!()) as unknown) as typeof fetch, hostTarget: TARGET }))
      .toEqual({ cached: false, reason: 'eval_gates_digest_mismatch', passed: false });
  });

  test('the readiness row prints the reason, and the Nov 28 timing only while the file is missing', () => {
    expect(row10('eval_gates_missing', false).detail).toContain('Sat Nov 28');
    expect(row10('eval_gates_failed:E1', false).detail).not.toContain('Nov 28');
    expect(row10(null, true).state).toBe('pass');
  });
});

describe('status and the swap never fetch', () => {
  test('the status document carries both booleans and reasons, and calls no fetch', async () => {
    const { dir, epoch } = shadow();
    const real = globalThis.fetch;
    globalThis.fetch = (() => { throw new Error('status must not touch the network'); }) as unknown as typeof fetch;
    try {
      const doc = await shadowStatusDocument({ key: 'k', dir });
      expect(doc.drills).toMatchObject({ backup_restore_passed: false, eval_gates_e1_e3: false, eval_gates_reason: 'eval_gates_missing', backup_reason: 'backup_drill_missing' });
      expect(doc.drills.eval_gates_reason).toBeDefined();
      expect(epoch.build?.gbrain_commit).toBe(COMMIT);
    } finally { globalThis.fetch = real; }
  });
});

/** A fake `fetch`: URL -> response; redirects and statuses as given. */
function fakeFetch(routes: Record<string, () => Response>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const route = routes[url];
    if (!route) return new Response('nope', { status: 404 });
    return route();
  }) as unknown as typeof fetch;
}
const pinUrl = `https://github.com/garrytan/gbrain/releases/download/${TAG}/gbrain-eval-gates.pin.json`;
const redirect = (to: string): Response => new Response(null, { status: 302, headers: { location: to } });

describe('fetchEvalGates (drill --evals)', () => {
  const fileText = JSON.stringify(gatesObject());
  const goodRoutes = (): Record<string, () => Response> => ({
    [pinUrl]: () => redirect('https://release-assets.githubusercontent.com/abc'),
    'https://release-assets.githubusercontent.com/abc': () => new Response(JSON.stringify(pinFor(fileText))),
    [evalUrl()]: () => new Response(fileText),
  });

  test('downloads the pin and the file it names, checks the digest and caches both; the verdict then passes offline', async () => {
    const { dir, epoch } = shadow();
    const seen: string[] = [];
    const result = await fetchEvalGates(dir, epoch, { fetch: fakeFetch(goodRoutes(), seen), hostTarget: TARGET, now: () => Date.parse('2026-11-28T12:00:00Z') });
    expect(result).toEqual({ cached: true, reason: null, passed: true });
    expect(seen).toEqual([pinUrl, 'https://release-assets.githubusercontent.com/abc', evalUrl()]);
    expect(readFileSync(cachePaths(dir).file, 'utf8')).toBe(fileText);
    expect(JSON.parse(readFileSync(cachePaths(dir).fetch, 'utf8'))).toEqual({ at: '2026-11-28T12:00:00.000Z', reason: null });
    expect(readEvalGatesVerdict(dir, epoch, TARGET).passed).toBe(true);
  });

  test('a fetched file for another platform is cached but is not a pass on this host', async () => {
    const { dir, epoch } = shadow();
    const result = await fetchEvalGates(dir, epoch, { fetch: fakeFetch(goodRoutes()), hostTarget: 'darwin-arm64' });
    expect(result.cached).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.reason).toStartWith('eval_gates_target_mismatch');
  });

  test.each([
    ['no pin on the release (404)', (r: Record<string, () => Response>) => { delete r[pinUrl]; }, 'eval_gates_fetch_http_404'],
    ['a redirect to a host that is not GitHub', (r: Record<string, () => Response>) => { r[pinUrl] = () => redirect('https://evil.example/pin.json'); }, 'eval_gates_fetch_redirect_refused'],
    ['a redirect to plain http', (r: Record<string, () => Response>) => { r[pinUrl] = () => redirect('http://objects.githubusercontent.com/x'); }, 'eval_gates_fetch_redirect_refused'],
    ['a pin over 64 KiB', (r: Record<string, () => Response>) => { r[pinUrl] = () => new Response('x'.repeat(65 * 1024)); }, 'eval_gates_fetch_too_large'],
    ['a pin that is not JSON', (r: Record<string, () => Response>) => { r[pinUrl] = () => new Response('<html>'); }, 'eval_gates_unreadable'],
    ['a pin for another release', (r: Record<string, () => Response>) => { r[pinUrl] = () => new Response(JSON.stringify(pinFor(fileText, p => { p.gbrain_tag = 'v0.1.0'; p.path = p.path; }))); }, 'eval_gates_pin_invalid: path'],
    ['a pin for another commit', (r: Record<string, () => Response>) => { r[pinUrl] = () => new Response(JSON.stringify(pinFor(fileText, p => { p.gbrain_commit = OTHER_COMMIT; }))); }, 'eval_gates_commit_mismatch'],
    ['a file whose bytes differ from the pin', (r: Record<string, () => Response>) => { r[evalUrl()] = () => new Response(fileText + ' '); }, 'eval_gates_digest_mismatch'],
    ['a file that is missing', (r: Record<string, () => Response>) => { delete r[evalUrl()]; }, 'eval_gates_fetch_http_404'],
    ['a file over 1 MiB', (r: Record<string, () => Response>) => { r[evalUrl()] = () => new Response('x'.repeat(1024 * 1024 + 1)); }, 'eval_gates_fetch_too_large'],
  ])('%s: nothing is cached and the reason is recorded', async (_name, tweak, reason) => {
    const { dir, epoch } = shadow();
    const routes = goodRoutes();
    tweak(routes);
    const result = await fetchEvalGates(dir, epoch, { fetch: fakeFetch(routes), hostTarget: TARGET });
    expect(result).toEqual({ cached: false, reason, passed: false });
    expect(readEvalGatesVerdict(dir, epoch, TARGET).reason).toBe('eval_gates_missing');
    expect(JSON.parse(readFileSync(cachePaths(dir).fetch, 'utf8')).reason).toBe(reason);
  });

  test('a pin whose URL uses evals_commit as the ref fails while the file is absent at that commit; the same pin with evals_ref works', async () => {
    // evals_commit names the build the results were measured on; the file is committed afterwards, so it is not at that commit.
    const atEvalsCommit = `https://raw.githubusercontent.com/garrytan/gbrain-evals/${EVALS_COMMIT}/eval/results/engine-bench/eval-gates/${TAG}/${EVALS_COMMIT}.json`;
    const oldStyle = (r: Record<string, () => Response>, pin: Record<string, unknown>): void => { r[pinUrl] = () => new Response(JSON.stringify(pin)); r[atEvalsCommit] = () => new Response('', { status: 404 }); };
    // 1. Old shape: no evals_ref at all.
    const bare = shadow();
    const noRef = goodRoutes();
    oldStyle(noRef, pinFor(fileText, p => { delete p.evals_ref; p.url = atEvalsCommit; }));
    expect(await fetchEvalGates(bare.dir, bare.epoch, { fetch: fakeFetch(noRef), hostTarget: TARGET })).toEqual({ cached: false, reason: 'eval_gates_pin_invalid: evals_ref', passed: false });
    // 2. evals_ref set to evals_commit: well formed, but the file is not there.
    const wrong = shadow();
    const atCommit = goodRoutes();
    oldStyle(atCommit, pinFor(fileText, p => { p.evals_ref = EVALS_COMMIT; p.url = atEvalsCommit; }));
    expect(await fetchEvalGates(wrong.dir, wrong.epoch, { fetch: fakeFetch(atCommit), hostTarget: TARGET })).toEqual({ cached: false, reason: 'eval_gates_fetch_http_404', passed: false });
    expect(readEvalGatesVerdict(wrong.dir, wrong.epoch, TARGET).reason).toBe('eval_gates_missing');
    // 3. The same pin with the evals_ref the publisher read the file at works.
    const right = shadow();
    expect(await fetchEvalGates(right.dir, right.epoch, { fetch: fakeFetch(goodRoutes()), hostTarget: TARGET })).toEqual({ cached: true, reason: null, passed: true });
  });

  test('a failed fetch keeps the good cache that is already there', async () => {
    const { dir, epoch } = shadow();
    expect((await fetchEvalGates(dir, epoch, { fetch: fakeFetch(goodRoutes()), hostTarget: TARGET })).passed).toBe(true);
    const routes = goodRoutes();
    delete routes[pinUrl];
    expect((await fetchEvalGates(dir, epoch, { fetch: fakeFetch(routes), hostTarget: TARGET })).cached).toBe(false);
    expect(readEvalGatesVerdict(dir, epoch, TARGET).passed).toBe(true);
    expect(buildDrillStatus(dir, epoch, TARGET).drills.eval_gates_last_fetch?.reason).toBe('eval_gates_fetch_http_404');
  });

  test('a fetch that throws (offline) and an epoch with no build both cache nothing', async () => {
    const { dir, epoch } = shadow();
    const offline = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect((await fetchEvalGates(dir, epoch, { fetch: offline, hostTarget: TARGET })).reason).toBe('eval_gates_fetch_failed');
    const bare = shadow({ build: null });
    expect((await fetchEvalGates(bare.dir, bare.epoch, { fetch: fakeFetch(goodRoutes()), hostTarget: TARGET })).reason).toBe('eval_gates_build_unknown');
  });

  test('a release-candidate build never fetches: its release tag is not a final tag', async () => {
    const { dir, epoch } = shadow({ build: { ...BUILD, gbrain_version: '0.60.764.0-rc.1' } });
    const seen: string[] = [];
    expect((await fetchEvalGates(dir, epoch, { fetch: fakeFetch(goodRoutes(), seen), hostTarget: TARGET })).reason).toBe('eval_gates_provisional');
    expect(seen).toEqual([]);
  });

  test('the file the pin names is cached byte for byte, so its digest keeps matching', async () => {
    const { dir, epoch } = shadow();
    await fetchEvalGates(dir, epoch, { fetch: fakeFetch(goodRoutes()), hostTarget: TARGET });
    expect(sha256(readFileSync(cachePaths(dir).file, 'utf8'))).toBe(JSON.parse(readFileSync(cachePaths(dir).pin, 'utf8')).sha256);
    expect(ADDON_SHA).toHaveLength(64);
  });
});

describe('fetchEvalGates never creates the shadow directory (review round 2)', () => {
  const fileText = JSON.stringify(gatesObject());
  const routes = (during: () => void = () => undefined): Record<string, () => Response> => ({
    [pinUrl]: () => { during(); return new Response(JSON.stringify(pinFor(fileText))); },
    [evalUrl()]: () => new Response(fileText),
  });

  test('a shadow that does not exist is not created, and nothing is fetched', async () => {
    const { dir, epoch } = shadow();
    rmSync(dir, { recursive: true, force: true });
    const seen: string[] = [];
    expect(await fetchEvalGates(dir, epoch, { fetch: fakeFetch(routes(), seen), hostTarget: TARGET })).toEqual({ cached: false, reason: 'shadow_gone', passed: false });
    expect(existsSync(dir)).toBe(false);
    expect(seen).toEqual([]);
  });

  test('without an epoch nothing is created or written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-eval-gates-bare-'));
    dirs.push(dir);
    expect(await fetchEvalGates(dir, null, { fetch: fakeFetch(routes()), hostTarget: TARGET })).toEqual({ cached: false, reason: 'eval_gates_build_unknown', passed: false });
    expect(existsSync(join(dir, 'drills'))).toBe(false);
  });

  test('a shadow deleted while the files download is not recreated, and nothing is cached', async () => {
    const { dir, epoch } = shadow();
    const result = await fetchEvalGates(dir, epoch, { fetch: fakeFetch(routes(() => rmSync(dir, { recursive: true, force: true }))), hostTarget: TARGET });
    expect(result).toEqual({ cached: false, reason: 'shadow_gone', passed: false });
    expect(existsSync(dir)).toBe(false);
  });

  test('a shadow replaced by a new one while the files download gets nothing from the old fetch', async () => {
    const { dir, epoch } = shadow();
    const replace = (): void => { rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, 'drills'), { recursive: true }); };
    const result = await fetchEvalGates(dir, epoch, { fetch: fakeFetch(routes(replace)), hostTarget: TARGET });
    expect(result).toEqual({ cached: false, reason: 'shadow_gone', passed: false });
    expect(existsSync(cachePaths(dir).file)).toBe(false);
    expect(existsSync(cachePaths(dir).fetch)).toBe(false);
  });

  test('a drills directory replaced while the files download gets nothing either', async () => {
    const { dir, epoch } = shadow();
    const replace = (): void => { rmSync(join(dir, 'drills'), { recursive: true, force: true }); mkdirSync(join(dir, 'drills')); };
    const result = await fetchEvalGates(dir, epoch, { fetch: fakeFetch(routes(replace)), hostTarget: TARGET });
    expect(result.reason).toBe('shadow_gone');
    expect(existsSync(cachePaths(dir).file)).toBe(false);
  });
});

describe('pinDir tells a directory from one that took its place (ext4 hands a freed inode straight back)', () => {
  const place = (): string => { const base = mkdtempSync(join(tmpdir(), 'gbrain-pin-')); dirs.push(base); const d = join(base, 'd'); mkdirSync(d); return d; };

  test('a pinned directory is live until it is deleted and recreated at the same path', () => {
    const d = place();
    const pin = pinDir(d)!;
    expect(pin.live()).toBe(true);
    rmSync(d, { recursive: true, force: true });
    expect(pin.live()).toBe(false);
    mkdirSync(d);
    expect(pin.live()).toBe(false);
    pin.close();
  });

  test('while a pin is held, no replacement directory is ever given the pinned inode', () => {
    const d = place();
    const pin = pinDir(d)!;
    const pinned = statSync(d).ino;
    for (let i = 0; i < 50; i++) {
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d);
      expect(statSync(d).ino).not.toBe(pinned);
      expect(pin.live()).toBe(false);
    }
    pin.close();
  });

  test('a pinned directory moved away and replaced is not live; one moved away alone is not live either', () => {
    const d = place();
    const pin = pinDir(d)!;
    renameSync(d, `${d}-moved`);
    expect(pin.live()).toBe(false);
    mkdirSync(d);
    expect(pin.live()).toBe(false);
    pin.close();
  });

  test('a missing path and a plain file have no pin, and a closed pin is never live', () => {
    const d = place();
    writeFileSync(join(d, 'f'), 'x');
    expect(pinDir(join(d, 'absent'))).toBeNull();
    expect(pinDir(join(d, 'f'))).toBeNull();
    const pin = pinDir(d)!;
    pin.close();
    pin.close();
    expect(pin.live()).toBe(false);
  });

  test('pinning writes nothing into the directory', () => {
    const d = place();
    const pin = pinDir(d)!;
    expect(readdirSync(d)).toEqual([]);
    pin.close();
  });
});

/**
 * The file gbrain-evals really emits (schema "engine-bench.eval-gates/1"), read from the published copy under
 * test/fixtures/eval-gates (see its README for the source path and commit). Master's parser read an integer schema and
 * plain numbers, so every real file was `eval_gates_unreadable` and swap criterion 10 could never pass.
 */
describe('the eval-gates file gbrain-evals emits', () => {
  const FIXTURE = join(import.meta.dir, 'fixtures', 'eval-gates', 'v0.60.777.0-8e36959c52cf.json');
  const REAL = readFileSync(FIXTURE, 'utf8');
  const real = JSON.parse(REAL) as Record<string, any>;
  const REAL_TAG = 'v0.60.777.0';
  const REAL_FORMAT = 7;

  /** The real file (or `patch`ed copy of it), pinned by its own digest, in a shadow whose epoch matches it except for the store format. */
  function judgeReal(patch?: (f: Record<string, any>) => void, opts: { format?: number; text?: string } = {}) {
    const text = opts.text ?? (patch ? JSON.stringify((() => { const f = JSON.parse(REAL); patch(f); return f; })()) : REAL);
    const { dir, epoch } = shadow({ build: { gbrain_commit: real.gbrain_commit, gbrain_version: REAL_TAG.slice(1), addon_target: TARGET }, addon: real.rust_addon_sha256 });
    writeStoreFiles(dir, 4096, opts.format ?? 19);
    writeCache(dir, text, pinFor(text, p => {
      p.gbrain_tag = REAL_TAG; p.gbrain_commit = real.gbrain_commit; p.evals_commit = real.evals_commit; p.path = evalPath(REAL_TAG, real.evals_commit);
      p.url = evalUrl(EVALS_REF, REAL_TAG, real.evals_commit); p.target = real.target;
    }));
    const verdict = readEvalGatesVerdict(dir, epoch, TARGET);
    return { verdict, status: buildDrillStatus(dir, epoch, TARGET).drills.eval_gates_reason };
  }
  /** One wrong shape: the real file, with the one field changed, is unreadable, where the unchanged file is read. */
  const unreadable = (patch: (f: Record<string, any>) => void): void => {
    expect(judgeReal().verdict.reason).toBe('eval_gates_format_mismatch');
    expect(judgeReal(patch).verdict).toEqual({ passed: false, reason: 'eval_gates_unreadable' });
  };

  test('the fixture is the published file byte for byte', () => {
    expect(sha256(REAL)).toBe('1cd7de69119fb5ed11cc4abff36307a7ce565f7652a77c237ded802ea61292e7');
    expect(real.schema_version).toBe('engine-bench.eval-gates/1');
    expect(real.engine_format_version).toBe(String(REAL_FORMAT));
  });

  test('is read, and the verdict moves past the parse step: its format "7" is not a store at FORMAT 19', () => {
    const judged = judgeReal();
    expect(judged.verdict).toEqual({ passed: false, reason: 'eval_gates_format_mismatch' });
    expect(judged.status).toBe('eval_gates_format_mismatch');
  });

  test('with the store at its own format the next reason is the gates themselves: E1 FAIL, and never a pass', () => {
    const judged = judgeReal(undefined, { format: REAL_FORMAT });
    expect(judged.verdict).toEqual({ passed: false, reason: 'eval_gates_failed:E1' });
    expect(judged.status).toBe('eval_gates_failed:E1');
    expect(judgeReal(f => { for (const g of ['E1', 'E2', 'E3']) f.gates[g].verdict = 'PASS'; }, { format: REAL_FORMAT }).verdict).toEqual({ passed: true, reason: null });
  });

  test('the fields it carries beyond what the verdict reads do not change the verdict', () => {
    const extra = (f: Record<string, any>): void => {
      f.engine_modes = [{ engine: 'rust', multi_user: false }]; f.provisional_note = 'x'; f.design_source = 'y'; f.swap_readiness_criterion_8 = { gating: false };
      f.something_new = { nested: [1, 2, 3] };
    };
    expect(judgeReal(extra).verdict.reason).toBe('eval_gates_format_mismatch');
    expect(judgeReal(f => { delete f.swap_readiness_criterion_8; delete f.design_source; delete f.provisional; }).verdict.reason).toBe('eval_gates_format_mismatch');
  });

  test('a PROVISIONAL file leaves out gbrain_tag, is read, and is never a pass', () => {
    const provisional = (f: Record<string, any>): void => { f.status = 'PROVISIONAL'; f.provisional = true; delete f.gbrain_tag; f.provisional_note = 'a diagnostic, not a result'; };
    const probe = JSON.parse(REAL);
    provisional(probe);
    expect('gbrain_tag' in probe).toBe(false);
    const judged = judgeReal(provisional, { format: REAL_FORMAT });
    expect(judged.verdict).toEqual({ passed: false, reason: 'eval_gates_provisional' });
    expect(judged.status).toBe('eval_gates_provisional');
    expect(judgeReal(f => { provisional(f); for (const g of ['E1', 'E2', 'E3']) f.gates[g].verdict = 'PASS'; }, { format: REAL_FORMAT }).verdict.reason).toBe('eval_gates_provisional');
  });

  test('schema_version is the string "engine-bench.eval-gates/1" and nothing else', () => {
    unreadable(f => { f.schema_version = 1; });
    unreadable(f => { f.schema_version = 'engine-bench.eval-gates/2'; });
    unreadable(f => { f.schema_version = 'engine-bench.eval-gates/1 '; });
    unreadable(f => { delete f.schema_version; });
  });

  test.each([
    ['an integer', 7],
    ['a float', 7.5],
    ['text with a decimal point', '7.0'],
    ['text with a leading space', ' 7'],
    ['text with a trailing newline', '7\n'],
    ['empty text', ''],
    ['a negative number as text', '-7'],
    ['hex text', '0x7'],
    ['a boolean', true],
    ['an array', ['7']],
  ])('engine_format_version that is %s is unreadable', (_name, value) => {
    unreadable(f => { f.engine_format_version = value; });
  });

  test('engine_format_version is decimal text compared as text: "07" is read and does not match 7, null is read and matches nothing', () => {
    expect(judgeReal(f => { f.engine_format_version = '07'; }, { format: REAL_FORMAT }).verdict.reason).toBe('eval_gates_format_mismatch');
    expect(judgeReal(f => { f.engine_format_version = null; }, { format: REAL_FORMAT }).verdict.reason).toBe('eval_gates_format_mismatch');
    expect(judgeReal(f => { f.engine_format_version = '19'; }, { format: 19 }).verdict.reason).toBe('eval_gates_failed:E1');
  });

  test.each([
    ['a number', 0.9],
    ['null', null],
    ['an array', ['R@5']],
    ['missing', undefined],
  ])('a gate threshold that is %s is unreadable (it is the plan\'s sentence)', (_name, value) => {
    unreadable(f => { if (value === undefined) delete f.gates.E2.threshold; else f.gates.E2.threshold = value; });
  });

  test('a gate measured value is whatever the emitter put there: an array, an object, null, a number or text', () => {
    expect(Array.isArray(real.gates.E1.measured)).toBe(true);
    expect(real.gates.E2.measured).toBeNull();
    for (const measured of [[], { a: 1 }, null, 0.5, 'text', true]) {
      expect(judgeReal(f => { f.gates.E3.measured = measured; }).verdict.reason).toBe('eval_gates_format_mismatch');
    }
  });

  test.each(['E1', 'E2', 'E3'])('a gate with no measured key at all is unreadable, even when every gate passes (%s)', name => {
    const allPass = (f: Record<string, any>): void => { for (const g of ['E1', 'E2', 'E3']) f.gates[g].verdict = 'PASS'; };
    expect(judgeReal(allPass, { format: REAL_FORMAT }).verdict).toEqual({ passed: true, reason: null });
    expect(judgeReal(f => { allPass(f); delete f.gates[name].measured; }, { format: REAL_FORMAT }).verdict).toEqual({ passed: false, reason: 'eval_gates_unreadable' });
    expect(judgeReal(f => { allPass(f); f.gates[name].measured = null; }, { format: REAL_FORMAT }).verdict).toEqual({ passed: true, reason: null });
  });

  test.each(['gbrain_commit', 'rust_addon_sha256'])('a %s that is not text is unreadable, and reading it never throws', field => {
    for (const value of [{ toString: null }, {}, [], [1], 7, true]) {
      expect(() => judgeReal(f => { f[field] = value; })).not.toThrow();
      expect(judgeReal(f => { f[field] = value; }).verdict).toEqual({ passed: false, reason: 'eval_gates_unreadable' });
    }
  });

  test.each([
    ['a number', 470],
    ['null', null],
    ['an object', { a: 1 }],
    ['text', 'rows'],
    ['missing', undefined],
  ])('gate rows that are %s are unreadable', (_name, value) => {
    unreadable(f => { if (value === undefined) delete f.gates.E1.rows; else f.gates.E1.rows = value; });
  });

  test.each([
    ['a row with a verdict nobody defined', (r: Record<string, any>) => { r.verdict = 'MAYBE'; }],
    ['a row with no verdict', (r: Record<string, any>) => { delete r.verdict; }],
    ['a row whose id is a number', (r: Record<string, any>) => { r.id = 1; }],
    ['a row whose benchmark is missing', (r: Record<string, any>) => { delete r.benchmark; }],
    ['a row whose gating is text', (r: Record<string, any>) => { r.gating = 'true'; }],
    ['a row whose reason is a number', (r: Record<string, any>) => { r.reason = 1; }],
    ['a row whose measured is an array', (r: Record<string, any>) => { r.measured = [1]; }],
    ['a row whose reading is an object', (r: Record<string, any>) => { r.reading = {}; }],
    ['a row whose losses is a number', (r: Record<string, any>) => { r.losses = 1; }],
    ['a row loss with no reason', (r: Record<string, any>) => { r.losses = [{ id: 'x' }]; }],
  ])('%s is unreadable', (_name, mutate) => {
    unreadable(f => { mutate(f.gates.E2.rows[0]); });
    unreadable(f => { f.gates.E1.rows.push(((): Record<string, any> => { const r = { ...f.gates.E1.rows[0] }; mutate(r); return r; })()); });
  });

  test('a row that is not an object is unreadable', () => {
    unreadable(f => { f.gates.E3.rows.push(null); });
    unreadable(f => { f.gates.E3.rows.push('cat22'); });
    unreadable(f => { f.gates.E3.rows.push([]); });
  });

  test.each([
    ['null', null],
    ['a number', 3],
    ['a list of text', ['cat22']],
    ['a loss with no gating flag', [{ id: 'cat22', reason: 'x' }]],
  ])('gate losses that are %s are unreadable', (_name, value) => {
    unreadable(f => { f.gates.E3.losses = value; });
  });

  test('every gate verdict is checked on the real file shape as well', () => {
    unreadable(f => { f.gates.E3.verdict = 'MAYBE'; });
    unreadable(f => { delete f.gates.E2; });
  });

  test.each([
    ['a list of text, which is the old shape', ['https://example.test/receipt']],
    ['a number', 1],
    ['null', null],
    ['an entry that is text', [...real.receipt_links, 'docs/x.json']],
    ['an entry with no role', [{ path: 'a.json', sha256: 'a'.repeat(64) }]],
    ['an entry with no path', [{ role: 'answers', sha256: 'a'.repeat(64) }]],
    ['an entry whose role is a number', [{ role: 1, path: 'a.json', sha256: 'a'.repeat(64) }]],
    ['an entry whose sha256 is 63 characters', [{ role: 'answers', path: 'a.json', sha256: 'a'.repeat(63) }]],
    ['an entry whose sha256 is 65 characters', [{ role: 'answers', path: 'a.json', sha256: 'a'.repeat(65) }]],
    ['an entry whose sha256 is uppercase', [{ role: 'answers', path: 'a.json', sha256: 'A'.repeat(64) }]],
    ['an entry whose sha256 is not hex', [{ role: 'answers', path: 'a.json', sha256: 'z'.repeat(64) }]],
    ['an entry with no sha256', [{ role: 'answers', path: 'a.json' }]],
  ])('receipt_links that are %s are unreadable', (_name, value) => {
    unreadable(f => { f.receipt_links = value; });
  });

  test('no receipt links at all is still a readable file', () => {
    expect(judgeReal(f => { f.receipt_links = []; }).verdict.reason).toBe('eval_gates_format_mismatch');
  });
});
