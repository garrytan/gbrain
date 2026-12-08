/**
 * The Anthropic Message Batches HTTP client (create, retrieve, list, results,
 * cancel, delete) plus the token-count call the lane uses to bound a request.
 * Official endpoint only: the lane refuses a custom base URL before it gets
 * here (gateway.ts batchLaneEligibility). The key comes from the engine scope
 * that queued the batch and never leaves this module except as a header.
 */

import { createHash } from 'node:crypto';

export const ANTHROPIC_API_BASE = 'https://api.anthropic.com/v1';
const ANTHROPIC_VERSION = '2023-06-01';

export interface BatchRequest { custom_id: string; params: Record<string, unknown> }

export interface ProviderBatch {
  id: string;
  processing_status: 'in_progress' | 'canceling' | 'ended';
  request_counts: { processing: number; succeeded: number; errored: number; canceled: number; expired: number };
  created_at?: string;
  ended_at?: string | null;
  expires_at?: string;
  results_url?: string | null;
}

export type ProviderResult =
  | { type: 'succeeded'; message: Record<string, unknown> }
  | { type: 'errored'; error: { type?: string; error?: { type?: string; message?: string } } }
  | { type: 'canceled' }
  | { type: 'expired' };

export interface ProviderResultLine { custom_id: string; result: ProviderResult }

/** The provider refused the key or the batch (401, 403, 404): the scope no longer matches. Holds the batch. */
export class BatchScopeRefused extends Error {
  constructor(readonly status: number) {
    super(`model_batch_scope_refused: the provider answered ${status} for this batch's key`);
    this.name = 'BatchScopeRefused';
  }
}

/** Any other provider answer outside 2xx. `definitive` is a 4xx that proves the request was refused unprocessed. */
export class BatchProviderError extends Error {
  constructor(readonly status: number, readonly errorType: string | null) {
    super(`model_batch_provider_error: the provider answered ${status}${errorType ? ` (${errorType})` : ''}`);
    this.name = 'BatchProviderError';
  }
  get definitive(): boolean { return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429; }
}

/** A non-secret fingerprint of where a batch lives: the endpoint host and a short hash of the key. */
export function scopeFingerprint(apiKey: string, base = ANTHROPIC_API_BASE): string {
  return `${new URL(base).host}#${createHash('sha256').update(apiKey).digest('hex').slice(0, 16)}`;
}

export class AnthropicBatches {
  constructor(private readonly apiKey: string, private readonly fetchImpl: typeof fetch = fetch, private readonly base = ANTHROPIC_API_BASE) {}

  private async call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: { 'x-api-key': this.apiKey, 'anthropic-version': ANTHROPIC_VERSION, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    if (res.ok) return res;
    if (res.status === 401 || res.status === 403 || res.status === 404) throw new BatchScopeRefused(res.status);
    let errorType: string | null = null;
    try { errorType = ((await res.json()) as { error?: { type?: string } }).error?.type ?? null; } catch { errorType = null; }
    throw new BatchProviderError(res.status, errorType);
  }

  async create(requests: readonly BatchRequest[], signal?: AbortSignal): Promise<ProviderBatch> {
    return (await this.call('POST', '/messages/batches', { requests }, signal)).json() as Promise<ProviderBatch>;
  }

  async retrieve(id: string, signal?: AbortSignal): Promise<ProviderBatch> {
    return (await this.call('GET', `/messages/batches/${encodeURIComponent(id)}`, undefined, signal)).json() as Promise<ProviderBatch>;
  }

  /** One page of the batches under this key, newest first; pass the previous page's `last_id` to read the next, older page. */
  async listPage(afterId?: string, signal?: AbortSignal): Promise<{ data: ProviderBatch[]; has_more: boolean; last_id: string | null }> {
    const query = afterId ? `limit=100&after_id=${encodeURIComponent(afterId)}` : 'limit=100';
    const page = await (await this.call('GET', `/messages/batches?${query}`, undefined, signal)).json() as { data?: ProviderBatch[]; has_more?: boolean; last_id?: string | null };
    return { data: page.data ?? [], has_more: page.has_more === true, last_id: page.last_id ?? null };
  }

  /** Every result line of an ended batch, in the provider's order (which is not the request order). */
  async results(id: string, signal?: AbortSignal): Promise<ProviderResultLine[]> {
    const text = await (await this.call('GET', `/messages/batches/${encodeURIComponent(id)}/results`, undefined, signal)).text();
    const lines: ProviderResultLine[] = [];
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (line) lines.push(JSON.parse(line) as ProviderResultLine);
    }
    return lines;
  }

  async cancel(id: string, signal?: AbortSignal): Promise<ProviderBatch> {
    return (await this.call('POST', `/messages/batches/${encodeURIComponent(id)}/cancel`, undefined, signal)).json() as Promise<ProviderBatch>;
  }

  async delete(id: string, signal?: AbortSignal): Promise<void> {
    await this.call('DELETE', `/messages/batches/${encodeURIComponent(id)}`, undefined, signal);
  }

  /** Input tokens the Messages API would count for `params` (generation-only fields stripped). */
  async countTokens(params: Record<string, unknown>, signal?: AbortSignal): Promise<number> {
    const { max_tokens: _m, temperature: _t, top_p: _p, top_k: _k, stop_sequences: _s, stream: _st, metadata: _md, service_tier: _st2, ...countable } = params;
    const res = await (await this.call('POST', '/messages/count_tokens', countable, signal)).json() as { input_tokens?: number };
    if (typeof res.input_tokens !== 'number' || !Number.isFinite(res.input_tokens)) throw new BatchProviderError(200, 'count_tokens_unreadable');
    return res.input_tokens;
  }
}
