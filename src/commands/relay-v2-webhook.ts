/**
 * Standalone CLI command group: `gbrain relay webhook <create|list|pause|resume|delete|deliveries|replay>`.
 *
 * Strictly pre-connect and engine-free: operates ONLY on the isolated
 * mode-0600 RelayV2Store (`<GBRAIN_HOME>/relay/relay-v2.sqlite`). Never imports
 * src/relay/ or BrainEngine.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { resolveDefaultRelayV2DbPath } from '../relay-session/paths.ts';
import { openRelayV2Store } from '../relay-session/store.ts';
import type { RelayV2WebhookDeliveryStatus } from '../relay-session/types.ts';
import {
  createRelayV2Webhook,
  deleteRelayV2Webhook,
  listRelayV2WebhookDeliveries,
  listRelayV2Webhooks,
  replayRelayV2WebhookDlq,
  setRelayV2WebhookStatus,
} from '../relay-session/webhooks.ts';

function hasFlag(args: readonly string[], flag: string): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === flag) return true;
  }
  return false;
}

function readFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') break;
    if (cur === flag && i + 1 < args.length) return args[i + 1];
  }
  return undefined;
}

function readFlagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') break;
    if (cur === flag && i + 1 < args.length) {
      out.push(args[i + 1]!);
      i++;
    }
  }
  return out;
}

function readFirstPositional(args: readonly string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') return args[i + 1];
    if (cur.startsWith('-')) {
      if (!cur.includes('=') && valueFlags.has(cur)) i++;
      continue;
    }
    return cur;
  }
  return undefined;
}

function parseCsvList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
}

function writePrivateSecretFileAtomic(filePath: string, secret: string): string {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory parent for secret file: ${dir}`);
  }
  const tmp = `${abs}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
  try {
    writeFileSync(fd, secret + '\n', 'utf8');
  } finally {
    closeSync(fd);
  }
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  try {
    renameSync(tmp, abs);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* silent-read-ok */ }
    throw err;
  }
  return abs;
}

async function emitOutput(jsonMode: boolean, payload: unknown, humanText: string): Promise<void> {
  if (jsonMode) {
    await writeStdoutFinal(JSON.stringify(payload, null, 2) + '\n');
    return;
  }
  await writeStdoutFinal(humanText.endsWith('\n') ? humanText : humanText + '\n');
}

function resolveCreateGrantId(store: ReturnType<typeof openRelayV2Store>, explicitGrantId: string | undefined): string {
  const nowMs = Date.now();
  if (explicitGrantId) return explicitGrantId;
  const active = store
    .listGrants({ include_revoked: false })
    .filter((g) => g.role !== 'worker' && g.revoked_at === null && Date.parse(g.expires_at) > nowMs)
    .sort((a, b) => {
      const rank = (r: string) => (r === 'admin' ? 0 : r === 'controller' ? 1 : r === 'observer' ? 2 : 3);
      return rank(a.role) - rank(b.role) || b.created_at.localeCompare(a.created_at);
    });
  if (active.length > 0) return active[0]!.grant_id;
  throw new Error(
    'No active non-worker grant found in relay-v2.sqlite. Create a grant first (gbrain relay grant create --principal <id> --role controller ...) or pass --grant-id <id>.',
  );
}

async function printWebhookHelp(): Promise<void> {
  await writeStdoutFinal(
    [
      'Usage: gbrain relay webhook <subcommand> [options]',
      '',
      'Manage Standard Webhooks v1.0.0 outbound subscriptions in relay-v2.sqlite.',
      '',
      'Subcommands:',
      '  create       --url <https://...> [--events <csv>] [--grant-id <id>] [--session-id <id>]',
      '               [--ttl-days <n>] [--allow-cidr <cidr>] [--out-secret-file <path>] [--db-path <path>] [--json]',
      '  list         [--grant-id <id>] [--db-path <path>] [--json]',
      '  pause        <webhook_id> [--db-path <path>] [--json]',
      '  resume       <webhook_id> [--db-path <path>] [--json]',
      '  delete       <webhook_id> [--db-path <path>] [--json]',
      '  deliveries   <webhook_id> [--status <pending|delivered|dlq>] [--limit <n>] [--db-path <path>] [--json]',
      '  replay       [<delivery_id> | --webhook-id <id>] [--db-path <path>] [--json]',
    ].join('\n') + '\n',
  );
}

export async function runRelayV2Webhook(args: string[]): Promise<void> {
  const action = args[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    await printWebhookHelp();
    return;
  }
  const rest = args.slice(1);
  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    await printWebhookHelp();
    return;
  }

  const jsonMode = hasFlag(rest, '--json');
  const dbPath = readFlagValue(rest, '--v2-db-path') ?? readFlagValue(rest, '--db-path') ?? resolveDefaultRelayV2DbPath();
  const grantId = readFlagValue(rest, '--grant-id');
  const store = openRelayV2Store({ dbPath });

  try {
    if (action === 'create') {
      const rawUrlArg = readFlagValue(rest, '--url');
      if (!rawUrlArg) throw new Error('gbrain relay webhook create requires --url <https://...|- (stdin)>');
      const url = rawUrlArg === '-' ? readFileSync(0, 'utf8').trim() : rawUrlArg;
      if (!url) throw new Error('gbrain relay webhook create received empty URL from stdin');
      const eventKinds = parseCsvList(readFlagValue(rest, '--events')) ?? ['approval.requested', 'handoff.completed'];
      const allowedCidrs = readFlagValues(rest, '--allow-cidr');
      const outSecretFile = readFlagValue(rest, '--out-secret-file');
      const ttlRaw = readFlagValue(rest, '--ttl-days');
      const ttlDays = ttlRaw ? Number.parseInt(ttlRaw, 10) : undefined;
      if (ttlDays !== undefined && (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 365)) {
        throw new Error('--ttl-days must be an integer between 1 and 365');
      }
      const ownerGrantId = resolveCreateGrantId(store, grantId);
      const created = createRelayV2Webhook(store, {
        grant_id: ownerGrantId,
        url,
        event_kinds: eventKinds,
        session_filter: readFlagValue(rest, '--session-id') ?? null,
        ttl_days: ttlDays,
        ...(allowedCidrs.length > 0 ? { netGuardPolicy: { allowedPrivateCidrs: allowedCidrs } } : {}),
      });
      let secretFile: string | undefined;
      if (outSecretFile) secretFile = writePrivateSecretFileAtomic(outSecretFile, created.secret);
      const outPayload = {
        ok: true,
        webhook: created.webhook,
        ...(secretFile ? { secret_file: secretFile } : { secret: created.secret }),
      };
      const human = secretFile
        ? `Created webhook ${created.webhook.webhook_id} -> ${created.webhook.url} (events=${created.webhook.event_kinds.join(',')}; signing secret written to ${secretFile})`
        : `Created webhook ${created.webhook.webhook_id} -> ${created.webhook.url} (events=${created.webhook.event_kinds.join(',')})\nSigning secret (shown once): ${created.secret}`;
      await emitOutput(jsonMode, outPayload, human);
      return;
    }

    if (action === 'list') {
      const webhooks = listRelayV2Webhooks(store, { grantId, includeDisabled: true, redactUrls: true });
      const human =
        webhooks.length === 0
          ? 'No Relay v2 webhooks configured.'
          : webhooks
              .map(
                (w) =>
                  `${w.webhook_id}  [${w.status}]  ${w.url}  events=${w.event_kinds.join(',')}  grant=${w.grant_id}`,
              )
              .join('\n');
      await emitOutput(jsonMode, { webhooks }, human);
      return;
    }

    const valueFlags = new Set(['--db-path', '--v2-db-path', '--grant-id', '--webhook-id', '--delivery-id', '--status', '--limit']);

    if (action === 'pause' || action === 'resume') {
      const webhookId = readFlagValue(rest, '--webhook-id') ?? readFirstPositional(rest, valueFlags);
      if (!webhookId) throw new Error(`gbrain relay webhook ${action} requires <webhook_id>`);
      const res = setRelayV2WebhookStatus(store, webhookId, action === 'resume' ? 'active' : 'disabled');
      if (!res.ok || !res.webhook) {
        await emitOutput(jsonMode, { ok: false, webhook_id: webhookId, error: res.reason ?? 'update_failed' }, `Failed to ${action} webhook ${webhookId}: ${res.reason ?? 'unknown'}`);
        setCliExitVerdict(1);
        return;
      }
      await emitOutput(jsonMode, { ok: true, webhook: res.webhook }, `Webhook ${res.webhook.webhook_id} is now ${res.webhook.status}`);
      return;
    }

    if (action === 'delete' || action === 'rm') {
      const webhookId = readFlagValue(rest, '--webhook-id') ?? readFirstPositional(rest, valueFlags);
      if (!webhookId) throw new Error('gbrain relay webhook delete requires <webhook_id>');
      const deleted = deleteRelayV2Webhook(store, webhookId);
      await emitOutput(jsonMode, { ok: deleted, webhook_id: webhookId, deleted }, deleted ? `Deleted webhook ${webhookId}` : `Webhook not found: ${webhookId}`);
      if (!deleted) setCliExitVerdict(1);
      return;
    }

    if (action === 'deliveries') {
      const webhookId = readFlagValue(rest, '--webhook-id') ?? readFirstPositional(rest, valueFlags);
      if (!webhookId) throw new Error('gbrain relay webhook deliveries requires <webhook_id>');
      const statusRaw = readFlagValue(rest, '--status');
      const allowedStatuses = new Set(['pending', 'delivered', 'dlq']);
      if (statusRaw !== undefined && !allowedStatuses.has(statusRaw)) {
        throw new Error(`Invalid --status '${statusRaw}': expected pending, delivered, or dlq`);
      }
      const limitRaw = readFlagValue(rest, '--limit');
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('--limit must be an integer between 1 and 200');
      const deliveries = listRelayV2WebhookDeliveries(store, { webhookId, status: statusRaw as RelayV2WebhookDeliveryStatus | undefined, limit });
      const human =
        deliveries.length === 0
          ? `No webhook deliveries found for ${webhookId}.`
          : deliveries
              .map(
                (d) =>
                  `${d.delivery_id}  [${d.status}]  attempts=${d.attempts}  seq=${d.event_seq}  ${d.mailbox_message_id ? 'mailbox=' + d.mailbox_message_id : 'session=' + d.session_id}  http=${d.last_status_code ?? '-'}${d.last_error ? '  err=' + d.last_error : ''}`,
              )
              .join('\n');
      await emitOutput(jsonMode, { webhook_id: webhookId, deliveries }, human);
      return;
    }

    if (action === 'replay') {
      const webhookId = readFlagValue(rest, '--webhook-id');
      const deliveryId = readFlagValue(rest, '--delivery-id') ?? (!webhookId ? readFirstPositional(rest, valueFlags) : undefined);
      if (!deliveryId && !webhookId) throw new Error('gbrain relay webhook replay requires <delivery_id> or --webhook-id <id>');
      const res = replayRelayV2WebhookDlq(store, { deliveryId, webhookId });
      await emitOutput(
        jsonMode,
        { ok: res.replayed > 0, ...res },
        `Re-queued ${res.replayed} DLQ webhook deliver${res.replayed === 1 ? 'y' : 'ies'} (refused=${res.refused})`,
      );
      if (res.replayed === 0 && res.refused > 0) setCliExitVerdict(1);
      return;
    }

    throw new Error(`Unknown relay webhook subcommand '${action}'. Run 'gbrain relay webhook --help'.`);
  } finally {
    store.close();
  }
}
