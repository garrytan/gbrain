/**
 * The multi-user trunk's known gap for an audience of several identities (GBRA-231, `PrivacyPolicy.audience`).
 *
 * With the store deriving the access policy itself (`accessDerivationOn()`: the access self-check, the case pinned here), a read for an
 * audience refuses before it reads anything: access_derive.rs has no audience form yet, so private-provenance.ts renders no audience
 * policy and the member refuses the caller by name (fail closed: it never answers a different set). With the derivation off, the store
 * answers the audience as PGLite does, and the parity case must stay equal.
 *
 * A parity case that reads for an audience spreads `AUDIENCE_DERIVATION_PIN` into its options and wraps the audience read in
 * `audienceDerivationStop`. The pin is armed only on a multi-user run with the derivation on (the CI self-check lane); there the case
 * must end on this refusal, and the day the derivation models an audience the case returns and the pin check fails, so the pin goes.
 */
import { MultiuserStopError, rustArmMultiuser } from './harness.ts';

const AUDIENCE_REFUSAL = 'excludePrivate for a caller whose member pages, grants or lineage widen the policy';

const AUDIENCE_DERIVATION_STOP = {
  code: 'engine_capability_missing',
  message: AUDIENCE_REFUSAL,
  owner: 'multi-user trunk: an audience form in access_derive.rs',
  due: '2026-12-09',
};

/**
 * Whether this run's Rust store derives the access policy for every member call: a multi-user run with the self-check sub-switch on
 * (`rustMultiuserSubSwitch('GBRAIN_RUST_ACCESS_SELF_CHECK', store)`, which `accessSelfCheckOn` reads inside each member call). Read once,
 * when the file loads, because the switch is only visible to `accessDerivationOn()` inside a store's call.
 */
const DERIVING = rustArmMultiuser() !== 'off' && process.env.GBRAIN_RUST_ACCESS_SELF_CHECK === '1';

/** The case option that arms the pin, only where the store derives the access policy. */
export const AUDIENCE_DERIVATION_PIN: { rustMultiuserStop?: typeof AUDIENCE_DERIVATION_STOP } =
  DERIVING ? { rustMultiuserStop: AUDIENCE_DERIVATION_STOP } : {};

/** Runs an audience read; with the derivation on, the store's audience refusal ends the case as the pinned stop. */
export async function audienceDerivationStop<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const e = error as { code?: string; message?: string } | null;
    if (DERIVING && e?.code === AUDIENCE_DERIVATION_STOP.code && String(e.message).includes(AUDIENCE_REFUSAL)) {
      throw new MultiuserStopError(AUDIENCE_DERIVATION_STOP.code, String(e.message));
    }
    throw error;
  }
}
