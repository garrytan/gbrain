/**
 * #7239: is a handler's error a deterministic refusal, one that fails the same way on every retry? The worker and the
 * dream inline drain end such a job at once (dead, one attempt) with the refusal on its result instead of burning its
 * retries; autopilot's freshness dispatch then backs off the source (autopilot-dispatch.ts).
 *
 * The error's registry code decides (error-registry.ts): a site that set `retryable` wins; otherwise a code whose class
 * is caller, consent or host_only and that the registry does not mark retryable is a refusal. Classes retryable, server
 * and unavailable stay retryable (a dependency can come back), so do the concurrency codes a re-read can clear, codes the
 * registry does not know, and errors with no code. An error with no code is looked through to its `cause`.
 */
import { JobRefusedError, UnrecoverableError, type JobRefusal } from './errors.ts';
import { OperationError } from '../ops/contract.ts';
import { codeClass, codeRetryable, isRegistryCode } from '../error-catalogue.ts';

const DETERMINISTIC_CLASSES = new Set(['caller', 'consent', 'host_only']);
const CONCURRENCY_CODES = new Set(['revision_conflict', 'page_identity_changed', 'concurrent_write']);
const FACTS_REFUSAL_ATTRIBUTION = Symbol.for('gbrain.factsRefusalAttribution');

interface AttachedFactsRefusal {
  origin_slug: string | null;
  original_request_id: string | null;
  target_slug: string;
  target_request_id: string;
  error_code: string | null;
  reason: string | null;
  destinations?: Array<{ target_slug: string; target_request_id: string; error_code: string | null; reason: string | null }>;
}

export function jobRefusal(err: unknown): JobRefusal | null {
  let e: unknown = err;
  for (let depth = 0; e instanceof Error && depth < 4; depth++, e = e.cause) {
    if (e instanceof JobRefusedError) return e.refusal;
    if (e instanceof UnrecoverableError) return null;
    const fields = e as { code?: unknown; reason?: unknown; detail?: unknown; retryable?: unknown };
    const code = e instanceof OperationError ? e.canonicalCode : fields.code;
    if (typeof code !== 'string') continue;
    const attached = (e as unknown as Record<symbol, unknown>)[FACTS_REFUSAL_ATTRIBUTION] as AttachedFactsRefusal | undefined;
    const reason = typeof fields.reason === 'string' ? fields.reason : attached?.reason ?? undefined;
    if (!isRegistryCode(code) || fields.retryable === true) return null;
    const refused = fields.retryable === false
      || (DETERMINISTIC_CLASSES.has(codeClass(code, reason)) && !codeRetryable(code, reason) && !CONCURRENCY_CODES.has(code));
    if (!refused) return null;
    const fix = e instanceof OperationError && e.fix ? e.toJSON().fix : undefined;
    const detail = typeof fields.detail === 'string' && /^[a-z0-9_:-]+$/i.test(fields.detail) ? fields.detail : undefined;
    const destinations = attached?.destinations?.length
      ? attached.destinations.map(d => ({ target_slug: d.target_slug, target_request_id: d.target_request_id, error_code: d.error_code, reason: d.reason }))
      : undefined;
    return {
      code,
      ...(reason !== undefined ? { reason } : {}),
      ...(detail !== undefined ? { detail } : {}),
      message: e.message,
      ...(attached?.original_request_id ? { original_request_id: attached.original_request_id } : {}),
      ...(attached?.origin_slug ? { origin_slug: attached.origin_slug } : {}),
      ...(attached?.target_slug ? { target_slug: attached.target_slug } : {}),
      ...(attached?.target_request_id ? { target_request_id: attached.target_request_id } : {}),
      ...(destinations ? { destinations } : {}),
      ...(fix !== undefined ? { fix } : {}),
      docs_cmd: ['gbrain', 'errors', code],
    };
  }
  return null;
}

/** The result a refused job stores. */
export function refusedJobResult(refusal: JobRefusal): Record<string, unknown> {
  return { job_outcome: 'refused', refusal };
}
