/**
 * Test-only preload for test/rust-cli-parity.serial.test.ts: it makes the Rust engine of one CLI child refuse a page
 * write with the engine's own typed refusal, so the harness can be checked on a setup write that was refused after
 * some pages were already written. Nothing in src/ reads it; it loads only when the harness passes it to `bun --preload`.
 *
 * GBRAIN_TEST_PARITY_REFUSE_PUT_AT=N: the Nth `putPage` call on a Rust engine (1-based) rejects with
 * `capabilityMissing('raw_sql', 'putPage', 'partial')`; every other call runs as usual.
 */
import { RustEngine } from '../../src/core/rust-engine.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';

const at = Number(process.env.GBRAIN_TEST_PARITY_REFUSE_PUT_AT);
if (Number.isSafeInteger(at) && at > 0) {
  const proto = RustEngine.prototype as unknown as { putPage: (...args: unknown[]) => Promise<unknown> };
  const served = proto.putPage;
  let calls = 0;
  Object.defineProperty(proto, 'putPage', {
    configurable: true, writable: true, enumerable: false,
    value: function putPage(this: unknown, ...args: unknown[]): Promise<unknown> {
      return ++calls === at ? Promise.reject(capabilityMissing('raw_sql', 'putPage', 'partial')) : served.apply(this, args);
    },
  });
}
