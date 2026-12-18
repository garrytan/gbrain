/**
 * A job id as typed: a positive integer written in full, the rule the thin-client route applies.
 * parseInt is not that rule: it answers 9 for the request UUID `9b1deb4d-…` and 12 for `12,34`.
 */
export function parseJobId(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}
