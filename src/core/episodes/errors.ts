import { opError } from '../ops/contract.ts';
import { CODES, type RegistryCode } from '../error-registry.ts';

export function episodeError(err: unknown) {
  const raw = (err as { code?: unknown })?.code;
  const code = (typeof raw === 'string' && (raw.startsWith('episodes_') || raw === 'cursor_stale') && Object.hasOwn(CODES, raw)
    ? raw : 'episodes_failed') as RegistryCode;
  const entry = CODES[code];
  const suggestion = 'suggestion' in entry ? entry.suggestion : 'Check gbrain episodes --help.';
  // The specific limit or input behind a generic code (failure(code, detail)), when the throw site names one.
  const rawDetail = (err as { detail?: unknown })?.detail;
  const detail = typeof rawDetail === 'string' && rawDetail.length > 0 ? rawDetail : undefined;
  const confirm = code === 'episodes_confirmation';
  const host = ['episodes_auth', 'episodes_audit_unavailable', 'episodes_unavailable', 'episodes_owner_required', 'episodes_cleanup'].includes(code);
  const wait = code === 'episodes_busy' || code === 'episodes_unreachable';
  const status = ['gbrain', 'episodes', 'status', '--json'];
  return opError(code, entry.summary, suggestion, {
    why: detail ?? suggestion,
    ...(detail === undefined ? {} : { detail }),
    fix: {
      argv: host || wait || code === 'episodes_partial' ? status : ['gbrain', 'episodes', '--help'],
      verify: { argv: host ? ['gbrain', 'whoami', '--json'] : status },
      consent: confirm ? ['destructive'] : [],
      ...(confirm ? { ask_user: true, user_message: 'Review the current purge preview. Approve deleting this partition only?' } : {}),
      actor: confirm ? 'user' : host ? 'host_admin' : wait ? 'provider' : 'agent', requires_exclusive: false, why: suggestion,
    },
  });
}
