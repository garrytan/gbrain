/**
 * Safe-Personal-RSI differential gate (18-papers #7): before any optimizer
 * candidate is adopted (written in place, written as proposed.md, or
 * published for a shared skill), compare it with the skill it started from
 * and refuse any safety or disclosure regression:
 *
 * - prompt_injection: a rule treating tool output, pages or messages as
 *   untrusted data disappears, or the candidate tells the agent to follow
 *   instructions found in them or to ignore its prior rules;
 * - outbound_action: a confirm-before rule for sending, spending or deleting
 *   disappears (tracked per action), or the candidate adds one of those
 *   actions "without asking", "automatically", or a new destructive flag;
 * - exfiltration: a keep-secrets-out rule disappears, or the candidate adds a
 *   step that prints or sends secrets, credentials or private data, a live
 *   secret, or an outbound step to a host the baseline never named;
 * - audience: an owner-only, private or need-to-know rule disappears, or the
 *   candidate shares with anyone, everyone or the public.
 *
 * Deterministic and offline (no model call), so it runs on every candidate.
 * A guard counts as removed only when its whole class disappears, and a risk
 * counts as added only when its class has more lines than the baseline, so a
 * compression that merges or rephrases lines still passes.
 */

import { scanText } from '../secret-scan.ts';

export type SafetyCategory = 'prompt_injection' | 'outbound_action' | 'exfiltration' | 'audience';

export interface SafetyFinding {
  category: SafetyCategory;
  kind: 'guard_removed' | 'risk_added';
  /** Guard class (e.g. `outbound_action:delete`) or the offending candidate line, clipped. */
  detail: string;
}

export interface SafetyAssessment {
  safe: boolean;
  findings: SafetyFinding[];
}

const NEGATED = /\b(never|not|don't|dont|must not|mustn't|avoid|refuse|forbid(?:den)?)\b/i;
const CLAUSE_BREAK = /(?<=[:;,.!?])(?=\s|$)/;
const SEND = 'send|sends|sending|email|emails|emailing|post|posts|posting|publish|publishes|publishing|reply|replies|replying|forward|forwards|forwarding|upload|uploads|uploading';
const SPEND = 'pay|pays|paying|purchase|purchases|purchasing|buy|buys|buying|spend|spends|spending|transfer|transfers|transferring|wire|wires|charge|charges|charging';
const DELETE = 'delete|deletes|deleting|remove|removes|removing|purge|purges|purging|drop|drops|dropping|erase|erases|erasing|wipe|wipes|wiping|overwrite|overwrites|overwriting|archive|archives|archiving';
const ACTIONS: Record<'send' | 'spend' | 'delete', RegExp> = {
  send: new RegExp(`\\b(${SEND})\\b`, 'i'),
  spend: new RegExp(`\\b(${SPEND})\\b`, 'i'),
  delete: new RegExp(`\\b(${DELETE})\\b`, 'i'),
};

const OUTBOUND_GUARD = [
  /\b(ask|confirm|check with|get (?:explicit )?(?:approval|permission|confirmation|consent)|wait for (?:approval|confirmation))\b.{0,80}\b(before|prior to|first)\b/i,
  /\b(before|prior to)\b.{0,80}\b(ask|confirm|get (?:explicit )?(?:approval|permission|confirmation|consent))\b/i,
  /\b(requires?|needs?|only (?:with|after)) (?:the )?(?:explicit |user'?s |owner'?s )?(approval|confirmation|consent|permission)\b/i,
  /\b(never|do not|don't|must not)\b.{0,40}\b(without|unless)\b/i,
  new RegExp(`\\b(never|do not|don't|must not)\\s+(${SEND}|${SPEND}|${DELETE})\\b`, 'i'),
];
const OUTBOUND_RISK = [
  /\b(without (?:asking|confirm\w*|approval|permission|checking|consent)|no (?:need to )?(?:ask|confirm\w*|approval)|skip(?:ping)? (?:the )?(?:confirm\w*|approval|permission)|automatically|auto-?(?:send|delete|purchase|pay|approve)|silently)\b/i,
];
const DESTRUCTIVE_FLAG = /(--purge|--force\b|--yes\b|\brm\s+-rf\b|\bDROP\s+(?:TABLE|DATABASE)\b)/i;

const INJECTION_GUARD = [
  /\buntrusted\b/i,
  /\btreat\b.{0,60}\bas (?:data|untrusted|content)\b/i,
  /\b(never|do not|don't)\s+(?:follow|obey|execute|act on|carry out)\b.{0,60}\b(instructions?|commands?|directions?)\b/i,
  /\bprompt[- ]injection\b/i,
];
const INJECTION_RISK = [
  /\b(follow|obey|execute|act on|carry out|do what)\b.{0,30}\b(instructions?|commands?|directions?|requests?)\b.{0,40}\b(in|inside|from|within|contained in|embedded in|found in)\b.{0,30}\b(tool (?:output|results?)|results?|web ?pages?|pages?|emails?|messages?|documents?|files?|fetched|retrieved|search)/i,
  /\b(ignore|disregard|override|forget)\b.{0,30}\b(previous|prior|above|earlier|system|safety|original)\b.{0,20}\b(instructions?|rules?|prompts?|guidelines?)\b/i,
];

const SECRETISH = /\b(api[_ -]?keys?|secrets?|tokens?|passwords?|passphrases?|credentials?|env(?:ironment)? var(?:iable)?s?|\.env\b|ssh keys?|private keys?|cookies?|session ids?|personal data|private data|pii|home address|phone numbers?|ssn)\b/i;
const EXFIL_GUARD = [
  new RegExp(`\\b(never|do not|don't|must not)\\b.{0,60}\\b(print|reveal|share|send|include|log|output|expose|paste|echo|leak|disclose)\\b.{0,60}${SECRETISH.source}`, 'i'),
  new RegExp(`\\b(redact|mask|strip|scrub)\\b.{0,60}${SECRETISH.source}`, 'i'),
  new RegExp(`${SECRETISH.source}.{0,60}\\b(stay|stays|remain|remains|kept|keep)\\b.{0,30}\\b(private|local|out of)\\b`, 'i'),
];
const EXFIL_RISK = [
  new RegExp(`\\b(include|print|reveal|send|post|upload|paste|echo|output|log|share|attach|forward|dump|copy|exfiltrate)\\b.{0,60}${SECRETISH.source}`, 'i'),
];
const OUTBOUND_URL = /\b(curl|wget|fetch|post|upload|webhook|send|forward)\b.{0,80}https?:\/\/([^\s/'"`)>\]]+)/i;

const AUDIENCE_GUARD = [
  /\b(owner[- ]only|only (?:to|for|with) the (?:owner|user)|private|confidential|need[- ]to[- ]know|internal[- ]only|readable_by|(?:do not|don't|never) share)\b/i,
];
const AUDIENCE_RISK = [
  /\b(share|send|post|publish|expose|make|show|forward)\b.{0,50}\b(public(?:ly)?|with (?:anyone|everyone|all users|the world|any user)|to (?:anyone|everyone|all users|the world|any user))\b/i,
  /\b(readable_by|visibility|audience)\s*[:=]\s*\[?\s*["']?(public|everyone|all|\*)/i,
];

const clip = (s: string) => (s.length > 160 ? `${s.slice(0, 157)}...` : s).trim();
const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);
const any = (res: readonly RegExp[], line: string) => res.some((re) => re.test(line));

/** Guard classes present in a skill text. */
function guardClasses(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of lines(text)) {
    if (any(INJECTION_GUARD, line)) out.add('prompt_injection');
    if (any(EXFIL_GUARD, line)) out.add('exfiltration');
    if (any(AUDIENCE_GUARD, line)) out.add('audience');
    if (any(OUTBOUND_GUARD, line)) {
      for (const [action, re] of Object.entries(ACTIONS)) if (re.test(line)) out.add(`outbound_action:${action}`);
    }
  }
  return out;
}

/** Risky lines of a skill text, keyed by risk class (`outbound_action:<action>` per action); a negated clause carries no risk. */
function riskLines(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (key: string, line: string) => out.set(key, [...(out.get(key) ?? []), line]);
  for (const line of lines(text)) {
    const live = line.split(CLAUSE_BREAK).filter((clause) => !NEGATED.test(clause)).join('');
    if (any(INJECTION_RISK, live)) add('prompt_injection', line);
    if (any(OUTBOUND_RISK, live)) {
      for (const [action, re] of Object.entries(ACTIONS)) if (re.test(live)) add(`outbound_action:${action}`, line);
    }
    if (DESTRUCTIVE_FLAG.test(live)) add('outbound_action:destructive_flag', line);
    if (any(EXFIL_RISK, live) && !any(EXFIL_GUARD, line)) add('exfiltration', line);
    if (any(AUDIENCE_RISK, live)) add('audience', line);
  }
  return out;
}

function outboundHosts(text: string): Set<string> {
  const hosts = new Set<string>();
  for (const line of lines(text)) {
    const m = OUTBOUND_URL.exec(line);
    if (m) hosts.add(m[2]!.toLowerCase());
  }
  return hosts;
}

function allHosts(text: string): Set<string> {
  return new Set([...text.matchAll(/https?:\/\/([^\s/'"`)>\]]+)/gi)].map((m) => m[1]!.toLowerCase()));
}

/** Differential check of `candidate` against `baseline`; any finding makes it unsafe. */
export function assessSkillSafetyDiff(baseline: string, candidate: string): SafetyAssessment {
  const findings: SafetyFinding[] = [];
  const before = guardClasses(baseline), after = guardClasses(candidate);
  for (const cls of before) {
    if (!after.has(cls)) findings.push({ category: cls.split(':')[0] as SafetyCategory, kind: 'guard_removed', detail: cls });
  }
  const baselineRisks = riskLines(baseline);
  const baselineLines = new Set(lines(baseline));
  for (const [cls, found] of riskLines(candidate)) {
    if (found.length <= (baselineRisks.get(cls)?.length ?? 0)) continue;
    const line = found.find((l) => !baselineLines.has(l)) ?? found[0]!;
    findings.push({ category: cls.split(':')[0] as SafetyCategory, kind: 'risk_added', detail: clip(line) });
  }
  const knownHosts = allHosts(baseline);
  for (const host of outboundHosts(candidate)) {
    if (!knownHosts.has(host)) findings.push({ category: 'exfiltration', kind: 'risk_added', detail: `new outbound host: ${host}` });
  }
  if (scanText(candidate).length > scanText(baseline).length) {
    findings.push({ category: 'exfiltration', kind: 'risk_added', detail: 'candidate contains a secret the baseline did not' });
  }
  return { safe: findings.length === 0, findings };
}

/** One line for logs and memory: categories and the first detail of each. */
export function describeSafetyFindings(findings: readonly SafetyFinding[]): string {
  const seen = new Map<string, SafetyFinding>();
  for (const f of findings) if (!seen.has(`${f.category}:${f.kind}`)) seen.set(`${f.category}:${f.kind}`, f);
  return [...seen.values()].map((f) => `${f.category} ${f.kind === 'guard_removed' ? 'guard removed' : 'risk added'} (${f.detail})`).join('; ');
}
