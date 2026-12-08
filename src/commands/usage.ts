/**
 * gbrain usage: standalone box-local cross-harness usage, spend, prompt-cache,
 * and run-status ledger CLI (--contract v1).
 *
 * Engine-free, local-only sidecar ($GBRAIN_HOME/.gbrain/usage.sqlite).
 * Strictly isolated from src/core/telemetry/*, BrainEngine, and remote MCP.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
export interface UsageCliResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
}
import {
  USAGE_CONTRACT_VERSION,
  USAGE_PRICING_VERSION,
  UsageLedgerError,
  drainHarnessSpool,
  importAlphaClawUsageDb,
  importClaudeCodeUsage,
  ingestUsageRecords,
  parseNdjsonRecords,
  queryCacheHealth,
  queryRuns,
  querySessionDetail,
  querySessionTimeSeries,
  querySessions,
  queryStatus,
  querySummary,
  type ClaudeCodeImportFormat,
  type UsageDegradedErrorEnvelope,
} from '../core/usage-ledger/index.ts';

export const USAGE_HELP = `Usage: gbrain usage <subcommand> [options]

Box-local multi-harness usage, spend, prompt-cache, and run-status ledger
($GBRAIN_HOME/.gbrain/usage.sqlite, mode 0600, engine-free).

Subcommands:
  ingest             Ingest NDJSON usage_event/tool_event/agent_run records (stdin, --file, or --spool-dir)
  record             Alias for ingest
  import-alphaclaw   Idempotent WAL-snapshot import from AlphaClaw usage.db
  import-claude-code Import local Claude Code JSONL transcripts or OTel log exports
  summary            Period spend/token summary with multi-harness & client breakdown
  sessions           Recent sessions across harnesses
  session <ref>      Single session detail with model breakdown and tool usage
  timeseries <ref>   Downsampled cumulative token/cost points for one session
  cache-health       Prompt-cache hit rates (measured rows only; excludes unknown-legacy)
  runs               Minimal no-content local agent_runs status table
  status             Sidecar schema version, pricing version, per-harness counts, spool drops

Common options:
  --json                 Emit machine-readable JSON
  --contract <v1>        Contract version (currently only v1)
  --gbrain-home <dir>    Override GBRAIN_HOME parent directory
  --help, -h             Show this help
`;

type UsageSubcommand =
  | 'ingest'
  | 'record'
  | 'import-alphaclaw'
  | 'import-claude-code'
  | 'summary'
  | 'sessions'
  | 'session'
  | 'timeseries'
  | 'cache-health'
  | 'runs'
  | 'status';

const COMMON_VALUE_FLAGS = new Set(['--contract', '--gbrain-home']);
const BOOLEAN_SWITCHES = new Set(['--json', '--help', '-h']);

// Fail-closed per-subcommand value-flag allowlists.
// Keeping every allowed flag explicitly named per subcommand prevents sibling
// commands in CLI_FLAG_REGISTRY from widening and rejects misplaced flags early.
const SUBCOMMAND_VALUE_FLAGS: Readonly<Record<UsageSubcommand, ReadonlySet<string>>> = {
  ingest: new Set(['--file', '--harness', '--spool-dir']),
  record: new Set(['--file', '--harness', '--spool-dir']),
  'import-alphaclaw': new Set(['--source-db-id', '--legacy-cache-before-ms']),
  'import-claude-code': new Set(['--format', '--since-ms', '--until-ms']),
  summary: new Set(['--days', '--tz', '--harness', '--client']),
  sessions: new Set(['--limit', '--harness', '--client']),
  session: new Set(['--harness']),
  timeseries: new Set(['--max-points', '--harness']),
  'cache-health': new Set(['--days', '--tz', '--harness']),
  runs: new Set(['--limit', '--harness', '--status']),
  status: new Set([]),
};

interface ParsedUsageArgs {
  subcommand: UsageSubcommand | null;
  positionals: string[];
  flags: Record<string, string>;
  json: boolean;
  help: boolean;
}

function isUsageSubcommand(val: string | undefined): val is UsageSubcommand {
  return val !== undefined && Object.hasOwn(SUBCOMMAND_VALUE_FLAGS, val);
}

export function parseUsageArgs(args: readonly string[]): ParsedUsageArgs {
  let subcommand: UsageSubcommand | null = null;
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  let json = false;
  let help = false;

  // Detect subcommand as the first non-flag token before parsing flags so
  // per-subcommand allowlists apply strictly regardless of flag ordering.
  let subIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--help' || tok === '-h') {
      help = true;
      continue;
    }
    if (tok === '--json') {
      json = true;
      continue;
    }
    if (!tok.startsWith('-')) {
      if (isUsageSubcommand(tok)) {
        subcommand = tok;
        subIdx = i;
        break;
      }
      throw new UsageLedgerError('usage_contract_mismatch', `Unknown usage subcommand: ${tok}`, false);
    }
    // Skip value of common flags appearing before subcommand
    const eq = tok.indexOf('=');
    const key = eq >= 0 ? tok.slice(0, eq) : tok;
    if (eq < 0 && COMMON_VALUE_FLAGS.has(key)) i++;
  }

  if (help && !subcommand) {
    return { subcommand: null, positionals, flags, json, help: true };
  }
  if (!subcommand) {
    return { subcommand: null, positionals, flags, json, help: args.length === 0 };
  }

  const allowedValueFlags = SUBCOMMAND_VALUE_FLAGS[subcommand];

  for (let i = 0; i < args.length; i++) {
    if (i === subIdx) continue;
    const tok = args[i];
    if (!tok.startsWith('-')) {
      positionals.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    const flagName = eq >= 0 ? tok.slice(0, eq) : tok;
    const inlineValue = eq >= 0 ? tok.slice(eq + 1) : undefined;

    if (BOOLEAN_SWITCHES.has(flagName)) {
      if (inlineValue !== undefined) {
        if (flagName === '--json' && inlineValue === 'true') {
          json = true;
          continue;
        }
        throw new UsageLedgerError(
          'usage_contract_mismatch',
          `Flag ${flagName} is a boolean switch and does not accept a value.`,
          false,
        );
      }
      if (flagName === '--json') json = true;
      if (flagName === '--help' || flagName === '-h') help = true;
      continue;
    }

    if (!COMMON_VALUE_FLAGS.has(flagName) && !allowedValueFlags.has(flagName)) {
      throw new UsageLedgerError(
        'usage_contract_mismatch',
        `Unsupported flag ${flagName} for "gbrain usage ${subcommand}".`,
        false,
      );
    }

    let value: string | undefined = inlineValue;
    if (value === undefined) {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
        throw new UsageLedgerError(
          'usage_contract_mismatch',
          `Flag ${flagName} requires a value.`,
          false,
        );
      }
      value = args[++i];
    }
    if (!value.trim()) {
      throw new UsageLedgerError(
        'usage_contract_mismatch',
        `Flag ${flagName} requires a non-empty value.`,
        false,
      );
    }
    flags[flagName] = value;
  }

  return { subcommand, positionals, flags, json, help };
}

function parseOptionalInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new UsageLedgerError('usage_contract_mismatch', `${flagName} must be an integer.`, false);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n)) {
    throw new UsageLedgerError('usage_contract_mismatch', `${flagName} is out of safe integer range.`, false);
  }
  return n;
}

function defaultClaudeProjectsDir(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) return join(configDir, 'projects');
  const home = process.env.HOME?.trim();
  return join(home || homedir(), '.claude', 'projects');
}

export interface UsageCommandDeps {
  readStdin?: () => Promise<string>;
}

async function readStdinText(deps?: UsageCommandDeps): Promise<string> {
  if (deps?.readStdin) return deps.readStdin();
  if (process.stdin.isTTY) {
    throw new UsageLedgerError('usage_contract_mismatch', 'usage ingest requires --file, --spool-dir, or piped stdin.', false);
  }
  return readFileSync(0, 'utf8');
}

function toDegradedEnvelope(err: unknown): UsageDegradedErrorEnvelope {
  if (err instanceof UsageLedgerError) return err.toEnvelope();
  return {
    ok: false,
    contract_version: USAGE_CONTRACT_VERSION,
    degraded: true,
    code: 'usage_ledger_unavailable',
    error: err instanceof Error ? err.message : 'Usage ledger command failed.',
    retryable: true,
  };
}

function formatHumanSummary(payload: unknown): string {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export async function runUsage(args: string[], deps?: UsageCommandDeps): Promise<UsageCliResult> {
  const wantsJson = args.includes('--json') || args.includes('--json=true');
  try {
    const parsed = parseUsageArgs(args);
    if (parsed.help || !parsed.subcommand) {
      return { exitCode: 0, stdout: USAGE_HELP };
    }

    const contract = parsed.flags['--contract'];
    if (contract !== undefined && contract !== USAGE_CONTRACT_VERSION) {
      throw new UsageLedgerError(
        'usage_contract_mismatch',
        `Unsupported --contract value "${contract}"; only "${USAGE_CONTRACT_VERSION}" is supported.`,
        false,
      );
    }

    const pathOpts = { gbrainHome: parsed.flags['--gbrain-home'] };
    let payload: unknown;

    switch (parsed.subcommand) {
      case 'ingest':
      case 'record': {
        const spoolDir = parsed.flags['--spool-dir'];
        const filePath = parsed.flags['--file'];
        const harness = parsed.flags['--harness'];
        if (spoolDir) {
          if (!harness) {
            throw new UsageLedgerError('usage_contract_mismatch', '--spool-dir requires --harness <name>.', false);
          }
          const ingested = drainHarnessSpool(harness, { ...pathOpts, spoolDir });
          payload = { ok: true, contract_version: USAGE_CONTRACT_VERSION, pricing_version: USAGE_PRICING_VERSION, ingested };
        } else {
          let rawText: string;
          if (filePath) {
            if (!existsSync(filePath)) {
              throw new UsageLedgerError('usage_ledger_unavailable', 'Input file does not exist.', false);
            }
            rawText = readFileSync(filePath, 'utf8');
          } else {
            rawText = await readStdinText(deps);
          }
          const records = parseNdjsonRecords(rawText);
          const ingested = ingestUsageRecords(records, { ...pathOpts, defaultHarness: harness });
          payload = { ok: true, contract_version: USAGE_CONTRACT_VERSION, pricing_version: USAGE_PRICING_VERSION, ingested };
        }
        break;
      }

      case 'import-alphaclaw': {
        const dbPath = parsed.positionals[0];
        if (!dbPath) {
          throw new UsageLedgerError('usage_contract_mismatch', 'import-alphaclaw requires <db-path>.', false);
        }
        const sourceDbId = parsed.flags['--source-db-id'];
        if (!sourceDbId) {
          throw new UsageLedgerError('usage_contract_mismatch', 'import-alphaclaw requires --source-db-id <id>.', false);
        }
        const legacyCacheBeforeMs = parseOptionalInt(parsed.flags['--legacy-cache-before-ms'], '--legacy-cache-before-ms');
        payload = importAlphaClawUsageDb(dbPath, {
          ...pathOpts,
          sourceDbId,
          legacyCacheBeforeMs,
        });
        break;
      }

      case 'import-claude-code': {
        const targetPath = parsed.positionals[0] ?? defaultClaudeProjectsDir();
        const formatRaw = parsed.flags['--format'] ?? 'auto';
        if (formatRaw !== 'auto' && formatRaw !== 'jsonl' && formatRaw !== 'otel') {
          throw new UsageLedgerError('usage_contract_mismatch', '--format must be auto, jsonl, or otel.', false);
        }
        payload = importClaudeCodeUsage(targetPath, {
          ...pathOpts,
          format: formatRaw as ClaudeCodeImportFormat,
          sinceMs: parseOptionalInt(parsed.flags['--since-ms'], '--since-ms'),
          untilMs: parseOptionalInt(parsed.flags['--until-ms'], '--until-ms'),
        });
        break;
      }

      case 'summary':
        payload = querySummary({
          ...pathOpts,
          days: parseOptionalInt(parsed.flags['--days'], '--days'),
          timeZone: parsed.flags['--tz'],
          harness: parsed.flags['--harness'],
          client: parsed.flags['--client'],
        });
        break;

      case 'sessions':
        payload = querySessions({
          ...pathOpts,
          limit: parseOptionalInt(parsed.flags['--limit'], '--limit'),
          harness: parsed.flags['--harness'],
          client: parsed.flags['--client'],
        });
        break;

      case 'session': {
        const ref = parsed.positionals[0];
        if (!ref) {
          throw new UsageLedgerError('usage_contract_mismatch', 'session requires <session-ref>.', false);
        }
        payload = querySessionDetail(ref, { ...pathOpts, harness: parsed.flags['--harness'] });
        break;
      }

      case 'timeseries': {
        const ref = parsed.positionals[0];
        if (!ref) {
          throw new UsageLedgerError('usage_contract_mismatch', 'timeseries requires <session-ref>.', false);
        }
        payload = querySessionTimeSeries(ref, {
          ...pathOpts,
          maxPoints: parseOptionalInt(parsed.flags['--max-points'], '--max-points'),
          harness: parsed.flags['--harness'],
        });
        break;
      }

      case 'cache-health':
        payload = queryCacheHealth({
          ...pathOpts,
          days: parseOptionalInt(parsed.flags['--days'], '--days'),
          timeZone: parsed.flags['--tz'],
          harness: parsed.flags['--harness'],
        });
        break;

      case 'runs':
        payload = queryRuns({
          ...pathOpts,
          limit: parseOptionalInt(parsed.flags['--limit'], '--limit'),
          harness: parsed.flags['--harness'],
          status: parsed.flags['--status'],
        });
        break;

      case 'status':
        payload = queryStatus(pathOpts);
        break;
    }

    const out = parsed.json ? `${JSON.stringify(payload)}\n` : formatHumanSummary(payload);
    return { exitCode: 0, stdout: out };
  } catch (err) {
    const envelope = toDegradedEnvelope(err);
    const exitCode = 1;
    if (wantsJson) {
      return { exitCode, stdout: `${JSON.stringify(envelope)}\n` };
    }
    return { exitCode, stdout: '', stderr: `[${envelope.code}] ${envelope.error}\n` };
  }
}
