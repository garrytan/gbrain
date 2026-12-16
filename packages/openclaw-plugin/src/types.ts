export interface PluginLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  debug?(msg: string): void;
}

export interface PluginConfig {
  port?: number;
  binaryPath?: string;
  brainFirstHook?: boolean;
}

export interface NormalizedPluginConfig {
  port: number;
  binaryPath: string | null;
  brainFirstHook: boolean;
}

export interface OpenClawConfigSnapshot {
  path?: string;
  exists?: boolean;
  raw?: string | null;
  hash?: string;
  parsed?: unknown;
  valid?: boolean;
  config?: Record<string, unknown>;
}

export interface OpenClawConfigMutateParams {
  base?: 'source' | 'runtime';
  baseHash?: string;
  afterWrite?: {
    mode: 'auto' | 'none';
    changePath?: string;
    note?: string;
  };
  mutate: (
    draft: Record<string, unknown>,
    ctx: { snapshot: OpenClawConfigSnapshot; previousHash?: string },
  ) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>;
}

export interface OpenClawPluginRuntime {
  config?: {
    loadConfig?: () => Record<string, unknown>;
    readConfigFileSnapshot?: () => Promise<OpenClawConfigSnapshot>;
    mutateConfigFile?: (params: OpenClawConfigMutateParams) => Promise<{
      config: Record<string, unknown>;
      snapshot: OpenClawConfigSnapshot;
      previousHash?: string;
    }>;
  };
  state?: {
    resolveStateDir?: (env?: NodeJS.ProcessEnv, homedir?: () => string) => string;
  };
}

export interface OpenClawServiceContext {
  config: Record<string, unknown>;
  workspaceDir?: string;
  stateDir: string;
  logger: PluginLogger;
}

export interface OpenClawService {
  id: string;
  start: (ctx: OpenClawServiceContext) => void | Promise<void>;
  stop?: (ctx: OpenClawServiceContext) => void | Promise<void>;
}

export interface OpenClawHookContext {
  inputProvenance?: { kind?: string };
  senderIsOwner?: boolean;
  sessionKey?: string;
  workspaceDir?: string;
  channelContext?: { chat?: { type?: string } };
  [key: string]: unknown;
}

export interface OpenClawPluginApi {
  id: string;
  name: string;
  version?: string;
  config: Record<string, unknown>;
  pluginConfig?: Record<string, unknown>;
  runtime?: OpenClawPluginRuntime;
  logger: PluginLogger;
  registerService(service: OpenClawService): void;
  on(
    hookName: string,
    handler: (event: Record<string, unknown>, ctx?: OpenClawHookContext) => unknown | Promise<unknown>,
    opts?: { priority?: number },
  ): void;
  registerCli?: (
    registrar: (ctx: { program: unknown; config: Record<string, unknown>; logger: PluginLogger }) => void | Promise<void>,
    opts?: { commands?: string[] },
  ) => void;
}

export interface ProfileKeyRecord {
  profileKey: string;
  openclawConfigPath: string;
  keyId: string;
  keyName: string;
  url: string;
  tokenSha256: string;
  previousTokenSha256?: string;
  previousUrl?: string;
  status: 'pending' | 'active' | 'revoked';
  updatedAt: string;
}

export interface LiveConsumerRecord {
  consumerId: string;
  profileKey: string;
  url: string;
  pid: number;
  procStartTime?: string;
  updatedAt: string;
}

export interface ManagedServerRecord {
  pid: number;
  pgid?: number;
  procStartTime?: string;
  url: string;
  mode: 'wrapper' | 'direct';
  wrapperPath?: string;
  updatedAt: string;
}

export interface PluginStateFile {
  schemaVersion: 1;
  profiles: Record<string, ProfileKeyRecord>;
  consumers?: Record<string, LiveConsumerRecord>;
  managedServer?: ManagedServerRecord;
}

export interface ResolvedBinary {
  path: string;
  source: 'config' | 'path' | 'standard' | 'managed';
  version?: string;
}

export function normalizePluginConfig(raw: Record<string, unknown> | undefined): NormalizedPluginConfig {
  const port = raw?.port === undefined ? 8787 : raw.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('GBrain port must be an integer between 1024 and 65535.');
  }
  const binaryPath = typeof raw?.binaryPath === 'string' ? raw.binaryPath.trim() || null : null;
  return { port, binaryPath, brainFirstHook: raw?.brainFirstHook !== false };
}

export function redactSecrets(text: string, secrets: readonly (string | undefined | null)[] = []): string {
  const values = secrets.filter((s): s is string => !!s && s.length >= 4).sort((a, b) => b.length - a.length);
  for (const value of values) text = text.replaceAll(value, '[REDACTED]');
  return text
    .replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(/gbrain_admin=[^;\s"']+|Bearer\s+[^\s"']+/gi, '[REDACTED]');
}
