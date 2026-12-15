/**
 * Each engine stores itself under this symbol. A page-transaction clone inherits it, and every forwarding proxy over an
 * engine (the autopilot guard, the shared-read wrappers) returns it through `Reflect.get`, so `engineKey` reaches the
 * engine from any of them without a registry. Kept in its own module so the engines import nothing else for it.
 */
export const ENGINE_ROOT: unique symbol = Symbol.for('gbrain.engine-root');
const ENGINE_OPEN = Symbol.for('gbrain.engine-open');

/** Installs a non-enumerable live-connection probe on an engine root without altering exported class types. */
export function attachEngineOpenProbe(engine: object, isOpen: () => boolean): void {
  Object.defineProperty(engine, ENGINE_OPEN, { value: isOpen, enumerable: false, configurable: true });
}

/** False when a concrete engine reports itself disconnected or disconnecting; true for engines without a probe. */
export function isEngineOpen(engine: object): boolean {
  const probe = (engine as Record<symbol, unknown>)[ENGINE_OPEN];
  return typeof probe === 'function' ? (probe as () => boolean)() === true : true;
}
