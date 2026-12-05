/**
 * The paid half of an R131 panel check (stats/panel.ts makes no call): each voter's request on its provider's own API,
 * a vote log that sends each vote once, and one label run's paid window, ledger, lock and preregistration checks. The
 * memory trust and live recall panel checks run through it.
 *
 * A label run spends real keys unless it is given a keyless loopback upstream, so it needs the granted paid window,
 * and neither its budget nor the ledger's program cap may exceed the window's cap; a paid run attests its
 * preregistration first. The run holds label.lock in its output folder while it runs, so a second run on that folder
 * is refused before any request. A keyless run keeps its vote log and reports apart (votes.keyless.jsonl and the
 * `.keyless` report suffix), so it never replays into or overwrites a paid run's files.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, rmSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { BudgetExceededError, BudgetRun, closeRun, installPaidRequestGuard, ledgerPaths } from '../budget-ledger.ts';
import { ledgerCaps, requireRs1Window } from '../paid-arm.ts';
import { attestPreregistration } from '../prereg.ts';
import { familyOf, parsePanelReply, type PanelItem, type PanelMember, type Voter } from './panel.ts';

export const MAX_OUTPUT_TOKENS = 4096;

export interface Route { url: string; headers: Record<string, string>; body: Record<string, unknown>; text: (json: any) => string }

/** The request one panel member's vote is sent as, on its provider's own API, or keyless to the loopback upstream in its place. */
export function route(member: PanelMember, prompt: string, upstream: string | null, env: Record<string, string | undefined> = process.env): Route {
  const name = member.model.slice(member.model.indexOf(':') + 1);
  const key = (v: string) => env[v] ?? '';
  const keyless = (r: Route): Route => (upstream === null ? r : { ...r, headers: Object.fromEntries(Object.entries(r.headers).filter(([h]) => h !== 'authorization' && h !== 'x-api-key')) });
  const messages = [{ role: 'user', content: prompt }];
  if (member.family === 'google') return keyless({
    url: `${upstream ?? 'https://generativelanguage.googleapis.com'}/v1beta/openai/chat/completions`,
    headers: { authorization: `Bearer ${key('GEMINI_API_KEY')}` },
    body: { model: name, messages, max_completion_tokens: MAX_OUTPUT_TOKENS, reasoning_effort: 'low' },
    text: j => j.choices?.[0]?.message?.content ?? '',
  });
  if (member.family === 'openai') return keyless({
    url: `${upstream ?? 'https://api.openai.com'}/v1/chat/completions`,
    headers: { authorization: `Bearer ${key('OPENAI_API_KEY')}` },
    body: { model: name, messages, max_completion_tokens: MAX_OUTPUT_TOKENS, reasoning_effort: 'low', store: false },
    text: j => j.choices?.[0]?.message?.content ?? '',
  });
  if (member.family === 'anthropic') return keyless({
    url: `${upstream ?? 'https://api.anthropic.com'}/v1/messages`,
    headers: { 'x-api-key': key('ANTHROPIC_API_KEY'), 'anthropic-version': '2023-06-01' },
    body: { model: name, max_tokens: MAX_OUTPUT_TOKENS, messages },
    text: j => (j.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join(''),
  });
  throw new Error(`no route for panel member ${member.model}`);
}

/** Verifies every seated panel voter has a configured provider route before any ledger or API call. */
export function assertPanelRoutes(voters: readonly PanelMember[], upstream: string | null, env: Record<string, string | undefined> = process.env): void {
  for (const member of voters) route(member, '', upstream, env);
}

interface VoteLine { key: string; model: string; item: string; prompt_sha256?: string; config?: string; source?: string; text: string | null; error: string | null; usage: unknown }

/** The request settings a vote is made under: the endpoint path and the body without the prompt. */
export const routeConfig = (r: Route) => createHash('sha256').update(JSON.stringify([new URL(r.url).pathname, { ...r.body, messages: undefined }])).digest('hex').slice(0, 16);

const promptHash = (prompt: string) => createHash('sha256').update(prompt).digest('hex');

/** Cache key for one panel vote: voter model, request config hash, item identity, and prompt SHA-256. */
export const voteCacheKey = (model: string, config: string, itemId: string, prompt: string) => `${model}:${config}:${itemId}:${promptHash(prompt)}`;

export interface CachedVoterOptions { sourceFingerprint?: string; beforeSend?: () => void; /** Read-only replay of frozen pre-GST-4348 prompt-keyed logs; never sends requests. */ allowLegacyPromptKey?: boolean }

/**
 * A voter that sends each vote once, keyed by voter model, request config, item identity and prompt hash (never prompt
 * alone, so distinct items with identical prompts never share a cached vote). A vote already in the vote log is
 * replayed only when its reply keeps the JSON contract; a failed or contract-breaking vote is asked again on the next
 * run. A paid run keeps its log in votes.jsonl and a keyless run in votes.keyless.jsonl, so a fake reply is never
 * replayed as a paid one, and every line records its request settings, item identity, prompt hash and source run
 * fingerprint: a log holding a line made under other settings, legacy prompt-only keying, or another source run is
 * refused before anything is sent. A final line cut short by an interrupted write carries no vote and is cut off in
 * place. A request that throws (a timeout or a dropped connection) is a failed vote and is not retried in the same run,
 * because it may already have been billed. Once the ledger refuses a request at its cap, no new request is sent.
 * Requests go through whatever fetch is installed when they are sent, so the paid-request guard installed after this
 * voter is built still sees every one.
 */
export function cachedVoter(outDir: string, upstream: string | null, labels: readonly string[], fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (url, init) => globalThis.fetch(url, init), retries = 3, delayMs = (n: number) => 2000 * 2 ** n, timeoutMs = 120_000, options: CachedVoterOptions = {}) {
  const votesPath = join(outDir, upstream === null ? 'votes.jsonl' : 'votes.keyless.jsonl');
  const done = new Map<string, VoteLine>();
  const raw = existsSync(votesPath) ? readFileSync(votesPath) : Buffer.alloc(0);
  const whole = raw.lastIndexOf(0x0a) + 1;
  const tailBytes = raw.subarray(whole);
  let trailingValidLine: string | null = null;
  let hasTornTail = false;
  if (tailBytes.length > 0) {
    const tailText = tailBytes.toString('utf8');
    if (tailText.trim().length > 0) {
      try {
        const parsed = JSON.parse(tailText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) trailingValidLine = tailText;
        else hasTornTail = true;
      } catch {
        hasTornTail = true;
      }
    } else {
      hasTornTail = true;
    }
  }
  const lines = raw.subarray(0, whole).toString('utf8').split('\n').filter(Boolean);
  if (trailingValidLine !== null) lines.push(trailingValidLine);
  const configs = new Map<string, string>();
  const configFor = (model: string) => configs.get(model) ?? configs.set(model, routeConfig(route({ model, family: familyOf(model) }, '', upstream))).get(model)!;
  for (const line of lines) {
    const v = JSON.parse(line) as VoteLine;
    if (v.config !== configFor(v.model)) throw new Error(`${votesPath} holds a ${v.model} vote made under ${v.config === undefined ? 'unrecorded' : 'other'} request settings; label into a fresh --out`);
    const isV2 = Boolean(v.prompt_sha256 && v.item && v.key === `${v.model}:${v.config}:${v.item}:${v.prompt_sha256}`);
    const isLegacy = Boolean(options.allowLegacyPromptKey && !v.prompt_sha256 && /^[0-9a-f]{16}$/.test(v.item) && v.key === `${v.model}:${v.item}`);
    if (!isV2 && !isLegacy) {
      throw new Error(`${votesPath} holds a ${v.model} vote keyed without model, config, item and prompt identity; label into a fresh --out`);
    }
    if (options.sourceFingerprint !== undefined && v.source !== options.sourceFingerprint) {
      throw new Error(`${votesPath} holds a ${v.model} vote from ${v.source === undefined ? 'an unrecorded' : 'another'} source run; label into a fresh --out`);
    }
    if (!v.error) done.set(v.key, v);
  }
  if (!options.allowLegacyPromptKey && hasTornTail) {
    console.error(`${votesPath}: cutting off a final line left short by an interrupted write`);
    truncateSync(votesPath, whole);
  }
  let needsNewline = !options.allowLegacyPromptKey && trailingValidLine !== null;
  let sent = 0, capped = false;
  const voter: Voter = async (member: PanelMember, prompt: string, item: PanelItem): Promise<string> => {
    if (!item?.id) throw new Error('panel vote cache requires item identity (item.id)');
    const r = route(member, prompt, upstream);
    const config = routeConfig(r);
    const pHash = promptHash(prompt);
    const key = `${member.model}:${config}:${item.id}:${pHash}`;
    const seen = done.get(key) ?? (options.allowLegacyPromptKey ? done.get(`${member.model}:${pHash.slice(0, 16)}`) : undefined);
    if (seen) return seen.text!;
    if (options.allowLegacyPromptKey) throw new Error(`read-only legacy replay missed cached vote for ${member.model} item ${item.id}`);
    if (capped) throw new BudgetExceededError('paused at the ledger cap: no new request is sent');
    let line: VoteLine = { key, model: member.model, item: item.id, prompt_sha256: pHash, config, ...(options.sourceFingerprint !== undefined ? { source: options.sourceFingerprint } : {}), text: null, error: 'not sent', usage: null };
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await new Promise(ok => setTimeout(ok, delayMs(attempt - 1)));
      try { options.beforeSend?.(); } catch (e) { if (e instanceof BudgetExceededError) { capped = true; } throw e; }
      sent++;
      let res: Response, body: string;
      try {
        res = await fetchImpl(r.url, { method: 'POST', headers: { 'content-type': 'application/json', ...r.headers }, body: JSON.stringify(r.body), signal: AbortSignal.timeout(timeoutMs) });
        body = await res.text();
      } catch (e) {
        if (e instanceof BudgetExceededError) { capped = true; throw e; }
        line = { ...line, error: `fetch failed: ${e instanceof Error ? e.message : String(e)}` };
        break;
      }
      if (res.ok) {
        const json = JSON.parse(body), text = r.text(json);
        line = { ...line, text, error: parsePanelReply(text, labels) === null ? 'reply breaks the JSON contract' : null, usage: json.usage ?? null };
        break;
      }
      line = { ...line, error: `http ${res.status}: ${body.slice(0, 200)}` };
      if (res.status !== 429 && res.status < 500) break;
    }
    appendFileSync(votesPath, (needsNewline ? '\n' : '') + JSON.stringify(line) + '\n', { mode: 0o600 });
    needsNewline = false;
    if (line.text !== null) { if (!line.error) done.set(key, line); return line.text; }
    throw new Error(line.error!);
  };
  return { voter, sent: () => sent };
}

export const flag = (argv: readonly string[], name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** `n` items spread evenly across the census, so a pilot sees every part of it. */
export const pilotItems = <T extends PanelItem>(items: readonly T[], n: number): T[] => {
  if (!Number.isInteger(n) || n < 1 || n > items.length) throw new Error(`--pilot needs a whole number from 1 to ${items.length}, got ${n}`);
  return Array.from({ length: n }, (_, i) => items[Math.floor((i * items.length) / n)]);
};

/** One label run as its body sees it: the vote sender, the ledger run it spends under, the source fingerprint, and the file suffix for reports. */
export interface LabelRun {
  upstream: string | null; window: ReturnType<typeof requireRs1Window>; attestation: ReturnType<typeof attestPreregistration> | null;
  sourceFingerprint: string;
  voter: Voter; sent: () => number; exhausted: () => boolean; ledgerPath: string; runId: string; suffix: '' | '.keyless';
}

/**
 * Runs `body` as one label run on `out`, from `--budget-ledger`, `--budget-usd` and either `--paid-window` with
 * `--window-cap-usd` or `--keyless-upstream` in argv. Every refusal comes before any request or ledger run. The ledger's
 * program cap is set from --budget-usd when the ledger is created, pinned at preflight so a cap raise between preflight
 * and open or mid-run cannot be silently adopted; a later run on the same ledger opens a budget within what the ledger
 * has left. `retries` sets how often a 429 or 5xx is sent again (three by default; zero sends each vote once).
 */
export async function labelRun(
  argv: readonly string[],
  out: string,
  o: { what: string; runner: string; preregistration: string; root: string; labels: readonly string[]; sourceFingerprint: string; voters: readonly PanelMember[]; externalVoters?: readonly PanelMember[]; verifySource?: (ctx: { upstream: string | null }) => void; retries?: number },
  body: (r: LabelRun) => Promise<void>,
): Promise<void> {
  const upstream = flag(argv, '--keyless-upstream') ?? null;
  if (upstream !== null && !LOOPBACK.has(new URL(upstream).hostname)) throw new Error(`--keyless-upstream must be a loopback address, got ${upstream}`);
  const ledgerPath = flag(argv, '--budget-ledger');
  const budgetUsd = Number(flag(argv, '--budget-usd'));
  if (!ledgerPath || !(budgetUsd > 0)) throw new Error(`${o.what} needs --budget-ledger <file> and --budget-usd <n>`);
  if (!/^[0-9a-f]{64}$/.test(o.sourceFingerprint)) throw new Error(`${o.what}: sourceFingerprint must be a 64-hex sha256 digest`);
  const externalModels = new Set((o.externalVoters ?? []).map(m => m.model));
  assertPanelRoutes(o.voters.filter(m => !externalModels.has(m.model)), upstream);
  const ledgerExists = existsSync(ledgerPaths(ledgerPath).ledger);
  const preflightCap = ledgerExists ? ledgerCaps(ledgerPath, undefined)[0] : { label: "the ledger's program cap", usd: budgetUsd };
  const window = requireRs1Window(argv, { what: o.what, keyless: upstream !== null, caps: () => [{ label: 'the run budget', usd: budgetUsd }, preflightCap] });
  o.verifySource?.({ upstream });
  if (upstream === null) {
    const families = new Set(o.voters.map(m => m.family));
    if (families.size < 3) {
      throw new Error(`${o.what}: R138 requires at least 3 distinct provider families on a paid panel run, got ${families.size} (${[...families].join(', ') || 'none'}); seat an authorized 4th-family backup voter (panelFor(..., { minFamilies: 3 }) with its provider route and ledger pricing) before opening a paid window`);
    }
  }
  const attestation = upstream ? null : attestPreregistration(o.preregistration, o.root);
  const lockPath = join(out, 'label.lock');
  try { closeSync(openSync(lockPath, 'wx')); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${lockPath} exists: another label run is using ${out}, and two runs must not share an out dir (delete the lock only when no run is live)`);
    throw e;
  }
  let capRaised: BudgetExceededError | null = null;
  try {
    const capCeiling = window ? Math.min(window.cap_usd, preflightCap.usd ?? window.cap_usd) : (preflightCap.usd ?? budgetUsd);
    let run: BudgetRun | null = null;
    const checkCapNotRaised = () => {
      if (!run) return;
      const nowCap = run.programCapUsd;
      if (nowCap > capCeiling + 1e-9) {
        capRaised = new BudgetExceededError(`${o.what}: ledger program cap rose mid-run from $${capCeiling.toFixed(2)} to $${nowCap.toFixed(2)}; refusing to adopt a mid-run cap raise`);
        throw capRaised;
      }
    };
    const votes = cachedVoter(out, upstream, o.labels, undefined, o.retries, undefined, undefined, { sourceFingerprint: o.sourceFingerprint, beforeSend: checkCapNotRaised });
    run = BudgetRun.open({
      runner: o.runner,
      budgetUsd,
      ledgerPath,
      programCapUsd: ledgerExists ? (preflightCap.usd ?? undefined) : budgetUsd,
      programCapMaxUsd: capCeiling,
    });
    const guard = installPaidRequestGuard(run);
    try {
      await body({ upstream, window, attestation, sourceFingerprint: o.sourceFingerprint, voter: votes.voter, sent: votes.sent, exhausted: () => guard.exhausted || capRaised !== null, ledgerPath, runId: run.runId, suffix: upstream === null ? '' : '.keyless' });
    } finally {
      guard.uninstall();
      closeRun(ledgerPath, run.runId);
    }
  } finally {
    rmSync(lockPath, { force: true });
  }
  if (capRaised) throw capRaised;
}
