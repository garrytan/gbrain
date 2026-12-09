/** Thin wrapper over @gskills/core/resolver/router adapting gbrain home -> configFile. */
import { join } from 'node:path';
import {
  pickSkills as corePickSkills,
  routerModel as coreRouterModel,
  type PickOutcome,
  type PickerOptions,
  type PickerSkill,
} from '@gskills/core/resolver/router';
import type { RouterSettings } from './config.ts';

export {
  PickerHttpError,
  ROUTER_FALLBACK_CODES,
  PICKER_PROMPT_VERSION,
  PICKER_FULL_CATALOG_MAX,
  PICKER_SHORTLIST,
  PICKER_PICKS,
  PICKER_DESCRIPTION_CHARS,
  PICKER_MAX_OUTPUT_TOKENS,
  PICKER_REASONING_OUTPUT_TOKENS,
  ROUTER_DEFAULT_MODELS,
  routerTimeoutMs,
  pickerPrompt,
  parsePickerReply,
  readRouterSpend,
  dispatchedTimeoutFallbackUsd,
  type RouterFallbackCode,
  type PickerSkill,
  type PickOutcome,
  type PickerOptions,
} from '@gskills/core/resolver/router';

export function routerModel(s: Pick<RouterSettings, 'model' | 'keyEnv'>, home: string, env: NodeJS.ProcessEnv): { model: string | null; key: string | null } {
  return coreRouterModel(s, join(home, 'config.json'), env);
}

export function pickSkills(
  home: string,
  message: string,
  skills: readonly PickerSkill[],
  s: RouterSettings,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  now: () => number = Date.now,
  opts: Omit<PickerOptions, 'configFile'> & { configFile?: string } = {},
): Promise<PickOutcome> {
  return corePickSkills(home, message, skills, s, timeoutMs, env, now, {
    ...opts,
    configFile: opts.configFile ?? join(home, 'config.json'),
  });
}
