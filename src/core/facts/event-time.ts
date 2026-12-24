/**
 * When an extracted fact happened: the extractor's own date, then the
 * caller's event time (`validFrom`), then the source turn's time (`turnAt`;
 * #6159: a session-corpus file's write time). Undefined lets the writer fall
 * back to now. `turnAt` is not part of the managed facts batch key, so using
 * it never re-keys a batch already tried.
 */
export function factEventTime(fact: { valid_from?: Date | null }, ctx: { validFrom?: Date; turnAt?: Date }): Date | undefined {
  return fact.valid_from ?? ctx.validFrom ?? ctx.turnAt;
}

/** Earliest event time a fact can carry: remember accepts valid_from in years 0001-9999, so reads with no lower bound use this, never the Unix epoch. */
export const EARLIEST_FACT_EVENT_TIME = new Date('0001-01-01T00:00:00.000Z');
