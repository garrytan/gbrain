/**
 * The retryable refusal a local caller gets while a serve's local writer registration waits on an engine swap fence
 * (persistence/provider.ts `registerServeLocalWriters`, persistence/identity.ts). Its own module so the CLI client
 * (local-client.ts) builds it without loading the registration code.
 */
import { opError, type OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';

export function localWriterRegistrationPending(lane: 'cli' | 'stdio'): OperationError {
  return opError('writer_registration_pending', `The running gbrain serve has not registered its ${lane} local writer yet, so nothing ran.`,
    `An engine swap fenced this brain's Rust store when the serve started; the serve registers its ${lane} local writer about a second after the swap accepts the fence. Nothing was written. Run the same request again in a few seconds; do not register or replace a writer for this.`,
    { fix: readFix('Reads the swap run that holds the fence without opening the brain.', { argv: ['gbrain', 'engine', 'swap', '--status', '--json'] }) });
}
