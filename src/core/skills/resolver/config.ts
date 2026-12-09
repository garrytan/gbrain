/** Thin wrapper over @gskills/core/resolver/config adapting gbrain home -> configFile. */
import { join } from 'node:path';
import {
  readResolverSection as coreReadResolverSection,
  readResolverSettings as coreReadResolverSettings,
  type ResolverSettings,
} from '@gskills/core/resolver/config';

export {
  DEFAULT_SESSION_TOKEN_BUDGET,
  MIN_SESSION_TOKEN_BUDGET,
  MAX_SESSION_TOKEN_BUDGET,
  SKILL_DIRS_MAX,
  SESSION_START_TOKEN_CAP,
  ROUTER_TIMEOUT_MS_MIN,
  ROUTER_TIMEOUT_MS_MAX,
  ROUTER_TIMEOUT_MS_CLAUDE_CODE_MAX,
  ROUTER_MAX_USD_PER_DAY_DEFAULT,
  ROUTER_MAX_USD_PER_DAY_MAX,
  ROUTER_USD_PER_MTOK_MAX,
  ROUTER_EXTRA_BODY_MAX_BYTES,
  OWNER_SENDERS_MAX,
  validateRouterModel,
  validateRouterBaseUrl,
  validateRouterKeyEnv,
  validateRouterUsdPerMtok,
  validateRouterExtraBody,
  validateRouterPromptVersion,
  validateRouterTimeout,
  validateRouterMaxUsd,
  routerSettings,
  validateSessionTokenBudget,
  validateTopK,
  validateMinMatch,
  validateTopGate,
  validateSkillDirs,
  configuredSkillDirs,
  validatePinned,
  configuredTopGate,
  laneTurnSettings,
  validateSessionStart,
  laneSessionStart,
  validateOwnerSenders,
  laneOwnerSenders,
  type ResolverSettings,
  type RouterSettings,
  type RouterUsdPerMtok,
  type LaneTurnSettings,
} from '@gskills/core/resolver/config';

export function readResolverSection(home: string): Record<string, unknown> {
  return coreReadResolverSection(join(home, 'config.json'));
}

export function readResolverSettings(home: string, env: NodeJS.ProcessEnv = process.env, harness?: string): ResolverSettings {
  return coreReadResolverSettings(join(home, 'config.json'), env, harness);
}
