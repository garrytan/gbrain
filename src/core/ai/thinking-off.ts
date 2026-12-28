/**
 * `ChatOpts.thinking: 'off'` (#5331): one provider-agnostic way for a call
 * with a strict output contract and a small `maxTokens` (an eval judge) to
 * opt out of a deployment-wide or model-default thinking mode, without the
 * call site knowing each provider's option shape.
 *
 * `thinkingOffControl` is the per-model capability table: which
 * provider-options namespace carries the per-call option, what to put there,
 * and whether that option turns reasoning fully off or only sets its floor.
 * The runtime (`applyThinkingOff`, `thinkingOffMaxOutputTokens`, both used by
 * `chat()`) and the judge cost estimates (`thinkingOffOutputCap` in
 * gateway.ts) read the same table, so a preflight prices the cap the call
 * sends.
 *
 * Native Anthropic (`anthropic`) rows follow Anthropic's extended-thinking docs
 * per model, with `effort: 'low'` pinned on the 5.5 rows so a configured
 * xhigh or max effort cannot invalidate the setting (#7567):
 *   - Claude Sonnet 5.5: `thinking: { type: 'between_tools' }` (`disabled` is
 *     a 400; between_tools at effort high or below is its off), reasoning off
 *   - Claude Haiku 5.5: `thinking: { type: 'disabled' }` (accepted only at
 *     effort high or below), reasoning off
 *   - older Claude: `thinking: { type: 'disabled' }`, reasoning off
 * Claude Opus 5.5 cannot turn thinking off and still gets `disabled` here:
 * pricing it with the thinking headroom puts the default fence-repair model
 * over its default per-page cap, so that row waits on its own fix.
 * Claude Opus 5.6 and Sonnet 5.6 cannot turn thinking off either (#13105):
 * every thinking type but `adaptive` is a 400, so they get adaptive thinking
 * at effort low and a cap of at least `ANTHROPIC_ADAPTIVE_HEADROOM`. At that
 * effort they think little, and the full thinking-model headroom would price
 * short budgeted calls (people labels, fence repair) over their default caps.
 * Other routes whose option turns reasoning off keep the requested cap:
 *   - DeepSeek (`deepseek`; thinking is on by default for v4):
 *     `thinking: { type: 'disabled' }`
 *   - OpenRouter-hosted DeepSeek (`openrouter` with a `deepseek/` model): same
 *   - Gemini 2.5 Flash and Flash-Lite: `thinkingConfig: { thinkingBudget: 0 }`
 *   - OpenAI models that accept `reasoningEffort: 'none'` (gpt-5.1, 5.2, 5.4,
 *     5.5, 5.6, and exact undated gpt-6-luna / gpt-6-sol / gpt-6.1-terra)
 *   - Particle (`particle`; thinking is on by default): `reasoningEffort:
 *     'none'`, sent as `reasoning_effort` on Chat Completions
 * Routes that cannot turn reasoning off send their floor and get the
 * thinking-model output headroom, because reasoning bills against the cap and
 * a judge-sized cap could come back empty:
 *   - Gemini 2.5 Pro: `thinkingBudget: 128` (never `thinkingLevel`)
 *   - Gemini 3.x and 4: the lowest `thinkingLevel` the model accepts (`minimal` is
 *     a 400 on 3.7/3.8 Flash, 3.x Pro, and Gemini 4 hydrogen/carbon/argon/neon,
 *     so those get `low`; never a budget)
 *   - OpenAI gpt-5/-mini/-nano (`minimal`) and the o-series (`low`)
 *   - other Gemini 3+ and OpenAI gpt-5/o-series reasoning ids: no option
 *     (an unsupported level or effort is a 400), headroom only.
 * Non-chat GPT-6+ models other than the three exact `none` ids (including
 * gpt-6.1-sol, gpt-6.2-sol, gpt-6*-astra, and dated snapshots) send
 * `reasoningEffort: 'low'` (supported by @ai-sdk/openai >= 3.0.145) while
 * keeping the caller's requested cap so budgeted short calls (fence repair's
 * $0.30/page cap and people-labeling's $0.25 daily cap) stay funded.
 * The option REPLACES any configured value under the same key: a configured
 * Anthropic `{type:'enabled', budgetTokens}` would otherwise be forwarded
 * verbatim, and a configured Google `thinkingConfig.thinkingLevel` merged
 * with `thinkingBudget` is a 400. Sibling options such as Anthropic
 * `cacheControl` or OpenAI `promptCacheKey` survive. A provider namespace
 * alone is not an off switch: only the native recipes listed here get an
 * option. Every other route is untouched; when it still thinks by default
 * (`isThinkingModel`: Claude 5 behind claude-cli, a local reasoning family,
 * GLM) its cap gets the headroom. A `deepseek` prefix whose configured
 * `provider_base_urls.deepseek` names another origin (an OpenAI-compatible
 * proxy such as Ollama Cloud) is not the native route (#7662): it gets no
 * option, since that server does not honour DeepSeek's switch, and its cap
 * gets the headroom like any other route that thinks by default.
 *
 * Gemini rows follow Google's generateContent thinking docs; OpenAI rows
 * follow the reasoning guide. Both were checked live on 2026-10-07
 * (docs/fix-wave-notes/capy-wave-9-followups.md).
 */

import { splitProviderModelId } from '../model-id.ts';
import { deepseek } from './recipes/deepseek.ts';

let configuredBaseUrls: Readonly<Record<string, string>> | undefined;

/** The gateway's configured `base_urls`, set by configureGateway and cleared with its state (#7662). */
export function setThinkingOffBaseUrls(urls: Readonly<Record<string, string>> | undefined): void {
  configuredBaseUrls = urls;
}

function nativeDeepseekRoute(): boolean {
  const url = configuredBaseUrls?.deepseek;
  if (!url) return true;
  try { return new URL(url).origin === new URL(deepseek.base_url_default!).origin; } catch { return false; }
}

export interface ThinkingOffControl {
  /** The provider-options namespace and the keys set there; absent when the route has no per-call option. */
  set?: { namespace: string; options: Record<string, unknown> };
  /** True when `set` turns reasoning fully off; false when the model keeps reasoning, so the cap gets headroom. */
  disables: boolean;
  /** True when a non-disabling route keeps the caller's requested cap instead of raising to headroom. */
  keepRequestedCap?: boolean;
  /** Output room this route needs instead of the caller's thinking-model headroom. */
  headroom?: number;
}

const THINKING_DISABLED: Record<string, unknown> = { thinking: { type: 'disabled' } };

const CLAUDE_55_RE = /^claude-(sonnet|haiku)-5-5(?:-\d{8})?$/;
const CLAUDE_55_THINKING: Readonly<Record<string, string>> = { sonnet: 'between_tools', haiku: 'disabled' };
const NATIVE_ANTHROPIC_ADAPTIVE_ONLY_RE = /^claude-(?:opus-5-[56]|sonnet-5-6|fable-5(?:-\d{1,2})?)(?:-\d{8})?$/;
const CLAUDE_56_RE = /^claude-(?:opus|sonnet)-5-6(?:-\d{8})?$/;
const ANTHROPIC_ADAPTIVE_HEADROOM = 4096;

/** True for native Anthropic ids that reject `thinking: { type: 'disabled' }` and require adaptive thinking steered by effort. */
export function isNativeAnthropicAdaptiveOnly(modelStr: string): boolean {
  const { provider, model } = splitProviderModelId(modelStr);
  return provider === 'anthropic' && NATIVE_ANTHROPIC_ADAPTIVE_ONLY_RE.test(model.trim().toLowerCase());
}

/**
 * Replace a configured thinking type Claude Opus 5.6 and Sonnet 5.6 reject
 * with adaptive thinking (#13105); the SDK does this only for the ids it
 * knows. A setting that meant no thinking gets effort low unless one is set.
 */
export function normalizeAnthropicThinking(providerOptions: Record<string, any>, modelStr: string): void {
  const { provider, model } = splitProviderModelId(modelStr);
  const options = providerOptions.anthropic;
  const type = options?.thinking?.type;
  if (provider !== 'anthropic' || !CLAUDE_56_RE.test(model.trim().toLowerCase()) || !type || type === 'adaptive') return;
  providerOptions.anthropic = { ...(type === 'enabled' ? {} : { effort: 'low' }), ...options, thinking: { type: 'adaptive' } };
}

function anthropicControl(model: string): ThinkingOffControl {
  if (CLAUDE_56_RE.test(model)) {
    return { set: { namespace: 'anthropic', options: { thinking: { type: 'adaptive' }, effort: 'low' } }, disables: false, headroom: ANTHROPIC_ADAPTIVE_HEADROOM };
  }
  const family = CLAUDE_55_RE.exec(model)?.[1];
  if (!family) return { set: { namespace: 'anthropic', options: THINKING_DISABLED }, disables: true };
  return { set: { namespace: 'anthropic', options: { thinking: { type: CLAUDE_55_THINKING[family] }, effort: 'low' } }, disables: true };
}

const GEMINI_ID_RE = /^gemini-(\d+(?:\.\d+)?)-(flash-lite|flash|pro|hydrogen|carbon|argon|neon)(?:-|$)/;
const GEMINI_NON_CHAT_RE = /-(?:image|tts|audio|live|transcribe|computer-use)(?:-|$)/;
const GEMINI_THINKING_LEVEL_FLOOR: Readonly<Record<string, 'minimal' | 'low'>> = {
  '3-flash': 'minimal',
  '3.5-flash': 'minimal',
  '3.6-flash': 'minimal',
  '3.7-flash': 'low',
  '3.8-flash': 'low',
  '3.1-flash-lite': 'minimal',
  '3.5-flash-lite': 'minimal',
  '3-pro': 'low',
  '3.1-pro': 'low',
  '4-hydrogen': 'low',
  '4-carbon': 'low',
  '4-argon': 'low',
  '4-neon': 'low',
};

function googleControl(model: string): ThinkingOffControl | undefined {
  if (GEMINI_NON_CHAT_RE.test(model)) return undefined;
  const m = GEMINI_ID_RE.exec(model);
  if (!m) return /^gemini-(?:flash|flash-lite|pro)-latest$/.test(model) ? { disables: false } : undefined;
  const version = Number.parseFloat(m[1]!);
  const tier = m[2]!;
  if (version < 2.5) return undefined;
  if (version === 2.5) {
    return tier === 'pro'
      ? { set: { namespace: 'google', options: { thinkingConfig: { thinkingBudget: 128 } } }, disables: false }
      : { set: { namespace: 'google', options: { thinkingConfig: { thinkingBudget: 0 } } }, disables: true };
  }
  if (version < 3) return { disables: false };
  const level = GEMINI_THINKING_LEVEL_FLOOR[`${m[1]}-${tier}`];
  return level
    ? { set: { namespace: 'google', options: { thinkingConfig: { thinkingLevel: level } } }, disables: false }
    : { disables: false };
}

const OPENAI_DATE_SUFFIX = '(?:-\\d{4}-\\d{2}-\\d{2})?$';
const OPENAI_EFFORT_NONE_RE = new RegExp(`^gpt-(?:5\\.[1245](?:-mini|-nano)?|5\\.6-(?:luna|sol|terra))${OPENAI_DATE_SUFFIX}`);
// @ai-sdk/openai accepts 'none' only for these three exact undated GPT-6 ids; dated snapshots floor at 'low'.
const OPENAI_GPT6_EFFORT_NONE_IDS = new Set(['gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-terra']);
const OPENAI_GPT6_REASONING_RE = /^gpt-[6-9](?:$|\.\d+(?:$|-)|-(?!chat))/;
const OPENAI_EFFORT_MINIMAL_RE = new RegExp(`^gpt-5(?:-mini|-nano)?${OPENAI_DATE_SUFFIX}`);
const OPENAI_EFFORT_LOW_RE = new RegExp(`^(?:o1|o3|o3-mini|o4-mini)${OPENAI_DATE_SUFFIX}`);
const OPENAI_REASONING_RE = /^(?:gpt-5|o\d)/;
const OPENAI_NON_REASONING_RE = /-chat(?:-|$)/;

function openaiControl(model: string): ThinkingOffControl | undefined {
  const effort = (reasoningEffort: string) => ({ namespace: 'openai', options: { reasoningEffort } });
  if (OPENAI_GPT6_EFFORT_NONE_IDS.has(model)) return { set: effort('none'), disables: true };
  if (OPENAI_GPT6_REASONING_RE.test(model)) return { set: effort('low'), disables: false, keepRequestedCap: true };
  if (OPENAI_EFFORT_NONE_RE.test(model)) return { set: effort('none'), disables: true };
  if (OPENAI_EFFORT_MINIMAL_RE.test(model)) return { set: effort('minimal'), disables: false };
  if (OPENAI_EFFORT_LOW_RE.test(model)) return { set: effort('low'), disables: false };
  if (OPENAI_REASONING_RE.test(model) && !OPENAI_NON_REASONING_RE.test(model)) return { disables: false };
  return undefined;
}

/** The thinking-off capability of a route, or undefined when the table has no row for it. */
export function thinkingOffControl(modelStr: string): ThinkingOffControl | undefined {
  const { provider, model: rawModel } = splitProviderModelId(modelStr);
  if (!provider) return undefined;
  if (provider === 'deepseek' && !nativeDeepseekRoute()) return undefined;
  const model = rawModel.trim().toLowerCase();
  if (provider === 'anthropic') return anthropicControl(model);
  if (provider === 'deepseek') return { set: { namespace: provider, options: THINKING_DISABLED }, disables: true };
  if (provider === 'openrouter') return model.startsWith('deepseek/') ? { set: { namespace: provider, options: THINKING_DISABLED }, disables: true } : undefined;
  if (provider === 'google') return googleControl(model);
  if (provider === 'openai') return openaiControl(model);
  if (provider === 'particle') return { set: { namespace: provider, options: { reasoningEffort: 'none' } }, disables: true };
  return undefined;
}

/** Set the route's thinking-off option in `providerOptions`; returns the same object. */
export function applyThinkingOff(
  providerOptions: Record<string, any>,
  modelStr: string,
): Record<string, any> {
  const set = thinkingOffControl(modelStr)?.set;
  if (!set) return providerOptions;
  providerOptions[set.namespace] = { ...(providerOptions[set.namespace] ?? {}), ...set.options };
  return providerOptions;
}

/**
 * A `thinking: 'off'` call's output cap: the requested cap where the route's
 * option turns reasoning off, otherwise at least the row's own headroom, or
 * `headroom` when it names none, for a model that keeps reasoning (a table row without a full off switch, or a route with no
 * row whose model thinks by default, `thinkingByDefault`).
 */
export function thinkingOffMaxOutputTokens(
  modelStr: string,
  requested: number,
  thinkingByDefault: boolean,
  headroom: number,
): number {
  const control = thinkingOffControl(modelStr);
  const keepsReasoning = control ? (!control.disables && !control.keepRequestedCap) : thinkingByDefault;
  return keepsReasoning ? Math.max(requested, control?.headroom ?? headroom) : requested;
}
