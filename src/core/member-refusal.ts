/**
 * Members an engine refuses to the code running now, known before the call.
 *
 * An engine that reaches its brain through another process (a Rust engine that is a client of its brain's owner,
 * local or served) refuses some read members to a remote caller before anything is sent. A caller that has a cheaper
 * route than catching that refusal (the request config snapshot reads per key instead of the whole table) asks here
 * first, so the refusal is never raised on its way. The engine records its check as a symbol property, so a wrapper
 * that forwards property reads (a view, a recording proxy) reaches it. An engine with no check refuses nothing here.
 */

const MEMBER_REFUSAL: unique symbol = Symbol.for('gbrain.member-refusal') as never;

type RefusalCheck = (member: string) => boolean;

/** Record `check` as the members `engine` refuses to the code running now; returns the function that removes it. */
export function setMemberRefusal(engine: object, check: RefusalCheck): () => void {
  Object.defineProperty(engine, MEMBER_REFUSAL, { value: check, configurable: true, enumerable: false, writable: false });
  return () => {
    if ((engine as Record<symbol, unknown>)[MEMBER_REFUSAL] === check) delete (engine as Record<symbol, unknown>)[MEMBER_REFUSAL];
  };
}

/** True when `engine` refuses `member` to the code running now before the call is sent. */
export function refusesMember(engine: object, member: string): boolean {
  const check = (engine as Record<symbol, unknown>)[MEMBER_REFUSAL];
  return typeof check === 'function' && (check as RefusalCheck)(member) === true;
}
