/**
 * The Auto-Ontology child environment (ao-arm.sh's `.env` for NVIDIA's harness) and the preflight that refuses an
 * environment in which any model call could leave the metering proxy.
 *
 * Why the preflight exists: Auto-Ontology resolves every model field as `<ROLE>_<FIELD>`, then `DEFAULT_MODELS_<FIELD>`,
 * then a built-in default, and the built-in endpoints are NVIDIA's own gateways (AO utils/model_config.py:29-58 at the
 * AO pin). An endpoint left unset does not fail; it silently sends the request, with whatever key it found, to
 * inference-api.nvidia.com. NeMo Gym's control-arm model falls back the same way (auto-ontology-eval
 * scripts/run_gym_arm.sh: `GYM_MODEL_URL` defaults to inference-api.nvidia.com). So the preflight requires every
 * endpoint NVIDIA's stack reads to point at the proxy's `/ao/v1` route, every key to be a proxy token, every model to be
 * a known alias, and no NVIDIA or provider key anywhere in the file.
 *
 * What `buildAoEnv` writes, for the proxy's base URL and one label's `mpwp-` token:
 *
 *   REASONING_*, NON_REASONING_*            ENDPOINT <proxy>/ao/v1, API_KEY the token, MODEL the role's alias
 *   EMBED_*                                 ENDPOINT <proxy>/ao/v1, MODEL voyage/<AO_EMBED_MODEL>
 *   RERANK_*                                ENDPOINT <proxy>/ao/v1/rerank (the path makes Auto-Ontology use its /rerank
 *                                           schema, AO utils/rerank.py:62-67), MODEL voyage/<AO_RERANK_MODEL>
 *   DEFAULT_MODELS_{ENDPOINT,API_KEY,MODEL} the same, with the reasoning alias, so no field falls through to NVIDIA
 *   GYM_MODEL, GYM_MODEL_URL                the control arm's model (C1) or the AO arm's discarded policy call, which
 *                                           auto-ontology-eval main.py:329-339 puts on the helper model
 *   AUTO_ONTOLOGY_GYM_<ROLE>_*              what ontology_sql_eval/gym/model_routing.py launch_env would export, so
 *                                           Gym's two inference_provider servers call the proxy too
 *   RAY_USAGE_STATS_ENABLED=0               Ray's usage report is a call home we do not make
 *   BIRD_INTERACT=false                     auto-ontology-eval's master switch for its BIRD-Interact flags
 *                                           (ontology_sql_eval/env.py); the shipped .env.example turns it on
 *
 * Extra prompts (SQL exemplars and value anchors) are not environment variables: they are on only when main.py gets
 * --sql-examples-csv or --value-anchors-csv, or the arm config gets sql_examples_csv or value_anchors_csv. ao-arm.sh
 * passes neither.
 *
 * Modes: `matched` puts every Auto-Ontology role on the model under test. `as-shipped` is the Opus sensitivity row:
 * Opus reasons and Sonnet helps, as NVIDIA's defaults have it (AO_AS_SHIPPED_HELPER_MODEL).
 *
 * CLI:
 *   bun eval/runner/ontology-sql/ao-env.ts write --ready-file <proxy ready.json> --label <label> --model <model> \
 *     --mode matched|as-shipped --arm C1|AO --out <env file> [--set KEY=VALUE ...]
 *   bun eval/runner/ontology-sql/ao-env.ts preflight --proxy-url <url> --env-file <file>
 *
 * `write` writes the file with mode 0600 and prints only its path. `preflight` prints one ok line, or exits 2 with
 * `<CODE>: ... Fix: <command>` on the first line of stderr and one line per problem after it; it names variables,
 * never values, and changes nothing.
 */
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { AO_ALIAS_FOR, AO_ALIASES, AO_EMBED_ALIAS, AO_RERANK_ALIAS, AO_ROUTE_PREFIX } from './ao-route-profile.ts';
import { AO_AS_SHIPPED_HELPER_MODEL, CONFIRMATORY_MODEL, MODELS_UNDER_TEST, type ModelUnderTest } from './models.ts';

export type AoEnvMode = 'matched' | 'as-shipped';
/** The two arms NVIDIA's harness runs: C1 its schema-only control, AO its auto_ontology_sql arm. */
export type AoHarnessArm = 'C1' | 'AO';

export const AO_ROLES = ['REASONING', 'NON_REASONING', 'EMBED', 'RERANK'] as const;
export const AO_GYM_ROLES = ['REASONING', 'NON_REASONING'] as const;

/** Endpoint variables NVIDIA's stack reads; each must be set and point at the proxy's AO route. */
export const AO_ENDPOINT_VARS = [
  ...AO_ROLES.map(r => `${r}_ENDPOINT`),
  'DEFAULT_MODELS_ENDPOINT',
  'GYM_MODEL_URL',
  ...AO_GYM_ROLES.map(r => `AUTO_ONTOLOGY_GYM_${r}_ENDPOINT`),
] as const;
export const AO_KEY_VARS = [...AO_ROLES.map(r => `${r}_API_KEY`), 'DEFAULT_MODELS_API_KEY', ...AO_GYM_ROLES.map(r => `AUTO_ONTOLOGY_GYM_${r}_API_KEY`)] as const;
export const AO_MODEL_VARS = [...AO_ROLES.map(r => `${r}_MODEL`), 'DEFAULT_MODELS_MODEL', 'GYM_MODEL', ...AO_GYM_ROLES.map(r => `AUTO_ONTOLOGY_GYM_${r}_MODEL`)] as const;
/** Legacy single-model names Auto-Ontology still reads as fallbacks (model_config.py _LEGACY_ENV); NVIDIA_API_KEY is refused outright. */
export const AO_LEGACY_VARS = ['BASE_URL', 'MODEL_NAME'] as const;

export type AoPreflightCode = 'AO_ENDPOINT_UNSET' | 'AO_PROVIDER_KEY_IN_ENV' | 'AO_UNKNOWN_ALIAS';

export class AoEnvRefusal extends Error {
  constructor(readonly code: AoPreflightCode | 'AO_ENV_BAD_INPUT', readonly problems: string[], readonly fix: string) {
    super(`${code}: ${problems.length} problem(s) in the Auto-Ontology environment; nothing was started. Fix: ${fix}\n${problems.map(p => `  - ${p}`).join('\n')}`);
    this.name = 'AoEnvRefusal';
  }
}

export interface AoEnvInput {
  /** The proxy's AO base URL, `<proxy>/ao/v1`. */
  aoBaseUrl: string;
  /** The label's `mpwp-` proxy token. */
  token: string;
  model: ModelUnderTest;
  mode: AoEnvMode;
  arm: AoHarnessArm;
}

const WRITE_FIX = 'bun eval/runner/ontology-sql/ao-env.ts write --ready-file <proxy ready.json> --label <label> --model <model> --mode matched --arm <C1|AO> --out <env file>';

/** The AO child environment. Throws AoEnvRefusal for a combination the plan does not run. */
export function buildAoEnv(input: AoEnvInput): Record<string, string> {
  const problems: string[] = [];
  if (!MODELS_UNDER_TEST.includes(input.model)) problems.push(`model ${JSON.stringify(input.model)} is not a model under test (${MODELS_UNDER_TEST.join(', ')})`);
  if (input.mode === 'as-shipped' && input.model !== CONFIRMATORY_MODEL) problems.push(`the as-shipped row runs on ${CONFIRMATORY_MODEL} only, not ${input.model}`);
  if (input.mode !== 'matched' && input.mode !== 'as-shipped') problems.push(`mode ${JSON.stringify(input.mode)} is neither matched nor as-shipped`);
  if (input.arm !== 'C1' && input.arm !== 'AO') problems.push(`arm ${JSON.stringify(input.arm)} is not one NVIDIA's harness runs (C1 or AO)`);
  if (!input.token.startsWith('mpwp-')) problems.push('the token is not a metering-proxy token (mpwp-...)');
  if (!input.aoBaseUrl.endsWith(AO_ROUTE_PREFIX)) problems.push(`the base URL does not end in ${AO_ROUTE_PREFIX}`);
  if (problems.length) throw new AoEnvRefusal('AO_ENV_BAD_INPUT', problems, WRITE_FIX);

  const reasoning = AO_ALIAS_FOR[input.model];
  const helper = input.mode === 'as-shipped' ? AO_ALIAS_FOR[AO_AS_SHIPPED_HELPER_MODEL] : reasoning;
  const triplet = (prefix: string, model: string, endpoint = input.aoBaseUrl) => ({ [`${prefix}_ENDPOINT`]: endpoint, [`${prefix}_API_KEY`]: input.token, [`${prefix}_MODEL`]: model });
  return {
    ...triplet('DEFAULT_MODELS', reasoning),
    ...triplet('REASONING', reasoning),
    ...triplet('NON_REASONING', helper),
    ...triplet('EMBED', AO_EMBED_ALIAS),
    ...triplet('RERANK', AO_RERANK_ALIAS, `${input.aoBaseUrl}/rerank`),
    ...triplet('AUTO_ONTOLOGY_GYM_REASONING', reasoning),
    ...triplet('AUTO_ONTOLOGY_GYM_NON_REASONING', helper),
    GYM_MODEL: input.arm === 'AO' ? helper : reasoning,
    GYM_MODEL_URL: input.aoBaseUrl,
    RAY_USAGE_STATS_ENABLED: '0',
    BIRD_INTERACT: 'false',
  };
}

/** One line per problem that would let a call leave the proxy, or name a model the AO route refuses; empty when the env is safe. */
export function aoPreflight(env: Record<string, string | undefined>, proxyUrl: string): { code: AoPreflightCode; problem: string }[] {
  const out: { code: AoPreflightCode; problem: string }[] = [];
  let proxy: URL;
  try { proxy = new URL(proxyUrl); } catch { return [{ code: 'AO_ENDPOINT_UNSET', problem: `--proxy-url is not a URL` }]; }
  const atProxy = (value: string) => {
    try {
      const u = new URL(value);
      return u.origin === proxy.origin && !u.username && !u.password && (u.pathname === AO_ROUTE_PREFIX || u.pathname.startsWith(`${AO_ROUTE_PREFIX}/`));
    } catch { return false; }
  };
  const where = (value: string) => { try { return new URL(value).origin; } catch { return 'a value that is not a URL'; } };
  const endpointVars = new Set<string>([...AO_ENDPOINT_VARS, ...Object.keys(env).filter(k => /_ENDPOINT$|_BASE_URL$|_URL$/.test(k) && k !== 'GYM_MODEL_URL'), ...AO_LEGACY_VARS.filter(k => k === 'BASE_URL' && env[k] !== undefined)]);
  for (const name of [...endpointVars].sort()) {
    const value = env[name];
    if (!value) { if ((AO_ENDPOINT_VARS as readonly string[]).includes(name)) out.push({ code: 'AO_ENDPOINT_UNSET', problem: `${name} is unset, so NVIDIA's stack falls back to its own gateway` }); continue; }
    if (/^(postgres(ql)?|mysql|sqlite):/i.test(value)) continue;
    if (!atProxy(value)) out.push({ code: 'AO_ENDPOINT_UNSET', problem: `${name} points at ${where(value)}, not at ${proxy.origin}${AO_ROUTE_PREFIX}` });
  }
  if (env.RERANK_ENDPOINT && atProxy(env.RERANK_ENDPOINT) && !env.RERANK_ENDPOINT.replace(/\/$/, '').endsWith('/rerank')) {
    out.push({ code: 'AO_ENDPOINT_UNSET', problem: 'RERANK_ENDPOINT does not end in /rerank, so Auto-Ontology would use its NIM ranking schema, which the AO route does not serve' });
  }
  if (env.NVIDIA_API_KEY !== undefined) out.push({ code: 'AO_PROVIDER_KEY_IN_ENV', problem: 'NVIDIA_API_KEY is present; the AO child gets proxy tokens only' });
  for (const [name, value] of Object.entries(env)) {
    if (value && /^(nvapi-|sk-)/.test(value)) out.push({ code: 'AO_PROVIDER_KEY_IN_ENV', problem: `${name} holds what looks like a provider key (nvapi- or sk-); the AO child gets proxy tokens only` });
  }
  for (const name of AO_KEY_VARS) {
    const value = env[name];
    if (!value || !value.startsWith('mpwp-')) out.push({ code: 'AO_ENDPOINT_UNSET', problem: `${name} is ${value ? 'not a metering-proxy token' : 'unset'}` });
  }
  for (const name of [...AO_MODEL_VARS, ...(env.MODEL_NAME !== undefined ? ['MODEL_NAME'] : [])]) {
    const value = env[name];
    if (!value || !Object.hasOwn(AO_ALIASES, value)) out.push({ code: 'AO_UNKNOWN_ALIAS', problem: `${name} is ${value ? 'not an alias the AO route serves' : 'unset'}` });
  }
  return out;
}

/** Throws AoEnvRefusal unless aoPreflight finds nothing. The code is the first problem's, endpoint problems first. */
export function assertAoPreflight(env: Record<string, string | undefined>, proxyUrl: string): void {
  const found = aoPreflight(env, proxyUrl);
  if (!found.length) return;
  const order: AoPreflightCode[] = ['AO_ENDPOINT_UNSET', 'AO_PROVIDER_KEY_IN_ENV', 'AO_UNKNOWN_ALIAS'];
  const code = order.find(c => found.some(f => f.code === c))!;
  throw new AoEnvRefusal(code, found.map(f => f.problem), WRITE_FIX);
}

/** Reads a dotenv file: KEY=VALUE lines, an optional `export `, single or double quotes, # comments. */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) value = value.slice(1, -1).replace(/'\\''/g, "'");
    else if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
    else value = value.replace(/\s+#.*$/, '');
    env[m[1]] = value;
  }
  return env;
}

/** A dotenv file bash can source (run_gym_arm.sh does `set -a; . ./.env`): every value single-quoted. */
export function formatEnvFile(env: Record<string, string>): string {
  return Object.entries(env).map(([k, v]) => `${k}='${v.replace(/'/g, "'\\''")}'`).join('\n') + '\n';
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const usage = 'usage: bun eval/runner/ontology-sql/ao-env.ts write --ready-file <json> --label <l> --model <m> --mode matched|as-shipped --arm C1|AO --out <file> [--set K=V ...]\n'
    + '       bun eval/runner/ontology-sql/ao-env.ts preflight --proxy-url <url> --env-file <file>';
  const need = (name: string) => flag(name) ?? (console.error(`ao-env: ${name} is required\n${usage}`), process.exit(2));
  try {
    if (argv[0] === 'preflight') {
      const proxyUrl = need('--proxy-url');
      const envFile = need('--env-file');
      const env = parseEnvFile(readFileSync(envFile, 'utf8'));
      assertAoPreflight(env, proxyUrl);
      console.log(`ao-env preflight ok: every Auto-Ontology endpoint in ${envFile} points at ${new URL(proxyUrl).origin}${AO_ROUTE_PREFIX} and every key is a proxy token`);
    } else if (argv[0] === 'write') {
      const ready = JSON.parse(readFileSync(need('--ready-file'), 'utf8')) as { ao?: { base_url: string; tokens: Record<string, string> } };
      const label = need('--label');
      if (!ready.ao) throw new AoEnvRefusal('AO_ENV_BAD_INPUT', ['the proxy ready file has no ao section'], 'start the proxy with --ao-profile');
      const token = ready.ao.tokens[label];
      if (!token) throw new AoEnvRefusal('AO_ENV_BAD_INPUT', [`the proxy issued no token for label ${label}`], 'pass a label named in the proxy\'s --labels');
      const extra = Object.fromEntries(argv.flatMap((a, i) => (a === '--set' ? [argv[i + 1].split(/=(.*)/s).slice(0, 2)] : [])));
      const env = { ...extra, ...buildAoEnv({ aoBaseUrl: ready.ao.base_url, token, model: need('--model') as ModelUnderTest, mode: need('--mode') as AoEnvMode, arm: need('--arm') as AoHarnessArm }) };
      const out = need('--out');
      writeFileSync(`${out}.tmp`, formatEnvFile(env), { mode: 0o600 });
      chmodSync(`${out}.tmp`, 0o600);
      renameSync(`${out}.tmp`, out);
      console.log(out);
    } else {
      console.error(usage);
      process.exit(2);
    }
  } catch (error) {
    if (!(error instanceof AoEnvRefusal)) throw error;
    console.error(error.message);
    process.exit(2);
  }
}
