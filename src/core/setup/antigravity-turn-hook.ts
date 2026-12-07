/**
 * antigravity-turn-hook.ts — Antigravity's native per-turn hook for the
 * brain-first rule: a named `gbrain-turn-rule` entry in
 * `~/.gemini/config/hooks.json` under `PreInvocation`.
 *
 * Antigravity fires `PreInvocation` before every model call in a turn with
 * `{ "invocationNum": 0, ... }` on the first call of each user turn and
 * `1, 2, ...` on subsequent tool-call loops (observed against agy 1.5.16).
 * Gating on `invocationNum` 0 injects the rule once per user turn as a
 * `systemMessage` via `injectSteps`, without duplicating it across tool loops
 * and without spawning a gbrain process per turn.
 *
 * Ownership is by the top-level `"gbrain-turn-rule"` key in `hooks.json`.
 * Unrelated hooks (e.g. other tools in `hooks.json`) are preserved untouched,
 * and a `"gbrain-turn-rule"` entry gbrain did not write is left alone and
 * reported.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { renderBrainFirstTurnRule, type BrainFirstAccess } from './brain-first.ts';

export const ANTIGRAVITY_TURN_HOOK_KEY = 'gbrain-turn-rule';
const TIMEOUT_SEC = 10;

export interface AntigravityTurnHookOutcome {
  action: 'write' | 'keep' | 'print' | 'remove' | 'skip';
  path: string;
  detail: string;
  snippet?: string;
}

export const antigravityHooksPath = (geminiHome: string) => join(geminiHome, 'config', 'hooks.json');

/** Self-contained POSIX `sh -c` command: injects the rule once per turn (`invocationNum` 0), returns `{}` on tool-loop invocations. */
export function antigravityTurnHookCommand(access: BrainFirstAccess): string {
  const payload = JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: renderBrainFirstTurnRule(access, 'antigravity') } }],
  }).replace(/'/g, '\\u0027');
  return `case "$(cat)" in *'"invocationNum":0'*|*'"invocationNum": 0'*) printf '%s\\n' '${payload}';; *) printf '{}\\n';; esac`;
}

function hookSpec(command: string): Record<string, unknown> {
  return { PreInvocation: [{ type: 'command', command, timeout: TIMEOUT_SEC }] };
}

/** True only when `command` is the exact shell template `antigravityTurnHookCommand` writes for gbrain's rule. */
export function isAntigravityTurnRuleCommand(command: unknown): command is string {
  if (typeof command !== 'string') return false;
  const m = /^case "\$\(cat\)" in \*'"invocationNum":0'\*\|\*'"invocationNum": 0'\*\) printf '%s\\n' '([^']*)';; \*\) printf '\{\}\\n';; esac$/.exec(command);
  if (!m) return false;
  try {
    const doc = JSON.parse(m[1]!) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: unknown } }> };
    const text = doc?.injectSteps?.[0]?.systemMessage?.systemMessage;
    return typeof text === 'string'
      && text.startsWith('GBrain: before answering this turn, check GBrain first (')
      && text.includes(') for the people, companies, projects, meetings and decisions it touches.')
      && command === `case "$(cat)" in *'"invocationNum":0'*|*'"invocationNum": 0'*) printf '%s\\n' '${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }).replace(/'/g, '\\u0027')}';; *) printf '{}\\n';; esac`;
  } catch {
    return false;
  }
}

function readManagedCommand(spec: unknown): string | null {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const obj = spec as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== 'PreInvocation') return null;
  const list = obj.PreInvocation;
  if (!Array.isArray(list) || list.length !== 1) return null;
  const h = list[0] as Record<string, unknown> | null;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
  if (h.type !== undefined && h.type !== 'command') return null;
  return isAntigravityTurnRuleCommand(h.command) ? h.command : null;
}

function readHooksDoc(path: string): { ok: true; doc: Record<string, unknown> } | { ok: false; error: string } {
  if (!existsSync(path)) return { ok: true, doc: {} };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: `${path} is not a JSON object` };
    return { ok: true, doc: raw as Record<string, unknown> };
  } catch (e) {
    return { ok: false, error: `${path} could not be parsed as JSON (${(e as Error).message})` };
  }
}

/** Files-only inspection for doctor and verifyTurnHook. */
export function inspectAntigravityTurnHook(geminiHome: string): { state: 'wired' | 'disabled' | 'absent'; path: string; command?: string } {
  const path = antigravityHooksPath(geminiHome);
  const parsed = readHooksDoc(path);
  if (!parsed.ok) return { state: 'absent', path };
  const entry = parsed.doc[ANTIGRAVITY_TURN_HOOK_KEY];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { state: 'absent', path };
  const obj = entry as Record<string, unknown>;
  if (obj.enabled === false) return { state: 'disabled', path };
  const list = Array.isArray(obj.PreInvocation) ? obj.PreInvocation : [];
  const match = list.find((h) => h && typeof h === 'object' && isAntigravityTurnRuleCommand((h as Record<string, unknown>).command)) as { command: string } | undefined;
  return match ? { state: 'wired', path, command: match.command } : { state: 'absent', path };
}

/** Install or update gbrain's `PreInvocation` turn-rule hook in `~/.gemini/config/hooks.json`. Never throws. */
export function syncAntigravityTurnHook(opts: { geminiHome: string; access: BrainFirstAccess; dryRun: boolean }): AntigravityTurnHookOutcome {
  const path = antigravityHooksPath(opts.geminiHome);
  const command = antigravityTurnHookCommand(opts.access);
  const spec = hookSpec(command);
  const snippet = JSON.stringify({ [ANTIGRAVITY_TURN_HOOK_KEY]: spec }, null, 2);
  const parsed = readHooksDoc(path);
  if (!parsed.ok) {
    return { action: 'print', path, detail: `${parsed.error}; add this entry to ${path} by hand`, snippet };
  }
  const existing = parsed.doc[ANTIGRAVITY_TURN_HOOK_KEY];
  if (existing !== undefined) {
    const ownedCmd = readManagedCommand(existing);
    if (!ownedCmd) {
      return { action: 'print', path, detail: `${ANTIGRAVITY_TURN_HOOK_KEY} in ${path} was edited or written outside gbrain, so setup left it`, snippet };
    }
    if (ownedCmd === command && JSON.stringify(existing) === JSON.stringify(spec)) {
      return { action: 'keep', path, detail: `PreInvocation turn-rule hook in ${path} is current` };
    }
  }
  if (!opts.dryRun) {
    try {
      const next = { ...parsed.doc, [ANTIGRAVITY_TURN_HOOK_KEY]: spec };
      atomicWriteTextFile(path, `${JSON.stringify(next, null, 2)}\n`, { freshMode: 0o600 });
    } catch (e) {
      return { action: 'print', path, detail: `${path} could not be updated (${(e as Error).message}); add this entry by hand`, snippet };
    }
  }
  return { action: 'write', path, detail: `PreInvocation turn-rule hook (${ANTIGRAVITY_TURN_HOOK_KEY}) in ${path}` };
}

/** Remove gbrain's `gbrain-turn-rule` entry from `~/.gemini/config/hooks.json`, leaving other hooks untouched. Never throws. */
export function removeAntigravityTurnHook(opts: { geminiHome: string; dryRun: boolean }): AntigravityTurnHookOutcome {
  const path = antigravityHooksPath(opts.geminiHome);
  if (!existsSync(path)) return { action: 'skip', path, detail: `no gbrain PreInvocation hook in ${path}` };
  const parsed = readHooksDoc(path);
  if (!parsed.ok) return { action: 'skip', path, detail: `${parsed.error}; left as it was` };
  const existing = parsed.doc[ANTIGRAVITY_TURN_HOOK_KEY];
  if (existing === undefined) return { action: 'skip', path, detail: `no gbrain PreInvocation hook in ${path}` };
  if (!readManagedCommand(existing)) {
    return { action: 'skip', path, detail: `${ANTIGRAVITY_TURN_HOOK_KEY} in ${path} was not written by gbrain; left as it was` };
  }
  if (!opts.dryRun) {
    try {
      const next = { ...parsed.doc };
      delete next[ANTIGRAVITY_TURN_HOOK_KEY];
      if (Object.keys(next).length === 0) unlinkSync(path);
      else atomicWriteTextFile(path, `${JSON.stringify(next, null, 2)}\n`, { freshMode: 0o600 });
    } catch (e) {
      return { action: 'skip', path, detail: `${path} could not be updated (${(e as Error).message})` };
    }
  }
  return { action: 'remove', path, detail: `PreInvocation turn-rule hook (${ANTIGRAVITY_TURN_HOOK_KEY}) from ${path}` };
}

/** Setup step wrapper: respects --remove / declined instructions / --no-hooks / GBRAIN_HOOKS=0. */
export function antigravityTurnHookStep(opts: { geminiHome: string; access: BrainFirstAccess; off: boolean; noHooks: boolean; dryRun: boolean }): AntigravityTurnHookOutcome {
  if (opts.off) return removeAntigravityTurnHook({ geminiHome: opts.geminiHome, dryRun: opts.dryRun });
  if (opts.noHooks) return { action: 'skip', path: antigravityHooksPath(opts.geminiHome), detail: 'hooks disabled (--no-hooks or GBRAIN_HOOKS=0); no PreInvocation hook installed' };
  return syncAntigravityTurnHook({ geminiHome: opts.geminiHome, access: opts.access, dryRun: opts.dryRun });
}
