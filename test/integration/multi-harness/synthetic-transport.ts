/**
 * Deterministic SyntheticOutboundTransport fault-injection sink for
 * HARNESS-287038 Tier-0 multi-harness integration tests ($0, zero live creds,
 * zero network calls).
 */

export interface OutboundSendRequest {
  opId: string;
  effectSlot: string;
  channel: string;
  intentKind: string;
  audience: readonly string[];
  payload: Record<string, unknown>;
  harnessId: string;
  providerIdempotencyKey?: string | null;
}

export interface OutboundSendRecord {
  receiptId: string;
  opId: string;
  effectSlot: string;
  channel: string;
  intentKind: string;
  audience: string[];
  payload: Record<string, unknown>;
  harnessId: string;
  providerIdempotencyKey: string | null;
  acceptedAtIso: string;
}

export class SyntheticOutboundTransport {
  readonly deliveries: OutboundSendRecord[] = [];
  private readonly byIdempotencyKey = new Map<string, OutboundSendRecord>();
  private seq = 0;

  /**
   * Simulates a provider send. If faultMode === 'crash_after_accept', the
   * provider accepts and records the delivery, then throws an ambiguous crash
   * error before the caller receives local ack (Cut C).
   */
  send(
    req: OutboundSendRequest,
    opts: { faultMode?: 'none' | 'crash_before_send' | 'crash_after_accept' } = {},
  ): OutboundSendRecord {
    const mode = opts.faultMode ?? 'none';
    if (mode === 'crash_before_send') {
      throw new Error('SYNTHETIC_CRASH_BEFORE_DISPATCH');
    }
    if (req.providerIdempotencyKey && this.byIdempotencyKey.has(req.providerIdempotencyKey)) {
      return this.byIdempotencyKey.get(req.providerIdempotencyKey)!;
    }
    const record: OutboundSendRecord = {
      receiptId: `rcpt_${++this.seq}`,
      opId: req.opId,
      effectSlot: req.effectSlot,
      channel: req.channel,
      intentKind: req.intentKind,
      audience: [...req.audience],
      payload: structuredClone(req.payload),
      harnessId: req.harnessId,
      providerIdempotencyKey: req.providerIdempotencyKey ?? null,
      acceptedAtIso: new Date().toISOString(),
    };
    this.deliveries.push(record);
    if (record.providerIdempotencyKey) {
      this.byIdempotencyKey.set(record.providerIdempotencyKey, record);
    }
    if (mode === 'crash_after_accept') {
      throw new Error('SYNTHETIC_CRASH_AFTER_PROVIDER_ACCEPT');
    }
    return record;
  }

  /** Read-only reconciliation probe used after Cut C crash without provider_idempotency_key. */
  probeByEffectSlot(effectSlot: string): OutboundSendRecord | null {
    return this.deliveries.find((d) => d.effectSlot === effectSlot) ?? null;
  }

  countForAudience(recipient: string): number {
    const norm = recipient.trim().toLowerCase();
    return this.deliveries.filter((d) => d.audience.includes(norm)).length;
  }

  reset(): void {
    this.deliveries.length = 0;
    this.byIdempotencyKey.clear();
    this.seq = 0;
  }
}
