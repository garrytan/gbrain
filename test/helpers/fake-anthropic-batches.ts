/** An in-memory Anthropic Message Batches API for the batch route's tests (#9820): records every call, never reaches the network. */
import { AnthropicBatches, BatchProviderError, BatchScopeRefused, type BatchRequest, type ProviderBatch, type ProviderResult, type ProviderResultLine } from '../../src/core/ai/batch/anthropic-batches.ts';

export class FakeBatches extends AnthropicBatches {
  calls: string[] = [];
  created: BatchRequest[][] = [];
  status = new Map<string, ProviderBatch>();
  resultsFor = new Map<string, ProviderResultLine[]>();
  createError: Error | null = null;
  countError = false;
  countRefused = false;
  deleteError: Error | null = null;
  retrieveError: Error | null = null;
  pageSize = 100;
  deleted: string[] = [];
  constructor() { super('sk-test'); }
  override async create(requests: readonly BatchRequest[]): Promise<ProviderBatch> {
    this.calls.push('create');
    const id = `msgbatch_${this.created.length}`;
    this.created.push([...requests]);
    const batch: ProviderBatch = { id, processing_status: 'in_progress', created_at: new Date().toISOString(),
      request_counts: { processing: requests.length, succeeded: 0, errored: 0, canceled: 0, expired: 0 } };
    this.status.set(id, batch);
    if (this.createError) throw this.createError;
    return batch;
  }
  override async retrieve(id: string): Promise<ProviderBatch> { this.calls.push('retrieve'); if (this.retrieveError) throw this.retrieveError; return this.status.get(id)!; }
  override async listPage(afterId?: string): Promise<{ data: ProviderBatch[]; has_more: boolean; last_id: string | null }> {
    this.calls.push('list');
    const all = [...this.status.values()].reverse();
    const start = afterId ? all.findIndex(b => b.id === afterId) + 1 : 0;
    const data = all.slice(start, start + this.pageSize);
    return { data, has_more: start + this.pageSize < all.length, last_id: data.at(-1)?.id ?? null };
  }
  override async results(id: string): Promise<ProviderResultLine[]> { this.calls.push('results'); return this.resultsFor.get(id) ?? []; }
  override async cancel(id: string): Promise<ProviderBatch> { this.calls.push('cancel'); return this.status.get(id)!; }
  override async delete(id: string): Promise<void> { this.calls.push('delete'); if (this.deleteError) throw this.deleteError; this.deleted.push(id); }
  override async countTokens(): Promise<number> { this.calls.push('count'); if (this.countRefused) throw new BatchScopeRefused(403); if (this.countError) throw new BatchProviderError(500, 'api_error'); return 50; }
  end(id: string, answer: (r: BatchRequest) => ProviderResult): void {
    const reqs = this.created[Number(id.split('_')[1])]!;
    this.status.set(id, { ...this.status.get(id)!, processing_status: 'ended', ended_at: new Date().toISOString(),
      request_counts: { processing: 0, succeeded: reqs.length, errored: 0, canceled: 0, expired: 0 } });
    this.resultsFor.set(id, reqs.map(r => ({ custom_id: r.custom_id, result: answer(r) })).reverse());
  }
}

/** A provider message carrying `text`, with fixed usage. */
export const anthropicMessage = (text: string) => ({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text }],
  stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
