/** Every function-valued factory, including inherited declarations, refuses before crossing the owner socket. No DB/addon. */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { OWNER_IPC_ROUTES } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { encodeValue, OwnerIpcEncodeError } from '../src/core/rust-engine/owner-ipc/codec.ts';
import { callableStoreMethods, functionStoreFactories } from './helpers/function-store-census.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string): string | null => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null;

test('declaration census follows inherited factories and callable store fields, not names or a fixed count', () => {
  const files = new Map([
    ['src/core/engine.ts', `import type { Parent } from './parent.ts';
      interface BrainEngine extends Parent { direct(): Promise<Child>; pingStore(): Promise<void>; data(): Promise<{ id: string }>; }
      interface Child extends Methods { id: string; } interface Methods { run(): Promise<void>; }`],
    ['src/core/parent.ts', `interface API { invoke: (n: number) => Promise<string>; }
      export interface Parent { arbitraryName(): Promise<API>; overloaded(x: string): Promise<void>; overloaded(x: number): Promise<API>; }`],
  ]);
  expect(functionStoreFactories(p => files.get(p) ?? null)).toEqual(['arbitraryName', 'direct', 'overloaded']);
  files.set('src/core/parent.ts', files.get('src/core/parent.ts')!.replace('arbitraryName()', 'newInheritedFactory()'));
  expect(functionStoreFactories(p => files.get(p) ?? null)).toContain('newInheritedFactory');
});

test('prototype and nonenumerable methods are still a callable Store even when codec would erase them', () => {
  class Inherited { requestedMethod() { return 'must not disappear'; } }
  const store = new Inherited();
  Object.defineProperty(store, 'hiddenMethod', { value: () => 'hidden', enumerable: false });
  expect(callableStoreMethods(store)).toEqual(['hiddenMethod', 'requestedMethod']);
  expect(encodeValue(store)).toEqual({}); // proves why serialization success must never determine factory safety
  expect(() => encodeValue({ requestedMethod() {} })).toThrow(OwnerIpcEncodeError);
});

test('every declared callable Store factory refuses by name with zero requests, owner dispatches and native calls', async () => {
  const factories = functionStoreFactories(read);
  expect(factories.length).toBeGreaterThan(0);
  const dir = mkdtempSync('/var/tmp/gbrain-owner-factories-');
  let nativeCalls = 0, dispatched = 0, requests = 0;
  const brain = new Proxy({}, { get(_o, key) {
    if (key === 'then') return undefined;
    return () => { nativeCalls++; throw new Error(`unexpected native call ${String(key)}`); };
  } });
  const owner: Record<string, unknown> = { kind: 'rust', capabilities: new Set(['persistence_journal', 'managed_persistence', 'telemetry']) };
  for (const member of factories) owner[member] = async () => {
    dispatched++;
    return (STORE_MEMBERS as Record<string, Function>)[member].call(owner, brain);
  };
  const server = await serveOwnerEngine(owner as unknown as BrainEngine, join(dir, 'owner.sock'));
  if (!server) throw new Error('owner test socket did not bind');
  const connection = await connectOwner(server.socketPath);
  const request = connection.request.bind(connection);
  connection.request = ((...args: Parameters<typeof request>) => { requests++; return request(...args); }) as typeof request;
  const client = { kind: 'rust', capabilities: new Set<string>() };
  const undo = installOwnerClient(client, connection);
  try {
    for (const member of factories) {
      const make = (STORE_MEMBERS as Record<string, Function>)[member];
      expect(typeof make, member).toBe('function');
      const store = await make.call(owner, brain);
      expect(callableStoreMethods(store).length, member).toBeGreaterThan(0);
      const error = await (client as unknown as Record<string, () => Promise<unknown>>)[member]().then(() => null, e => e);
      expect(error, member).toBeInstanceOf(OperationError);
      expect(error.code, member).toBe('engine_capability_missing');
      expect(error.detail, member).toContain(`member=${member}`);
      expect(error.detail, member).toContain('via=owner_ipc');
      expect(OWNER_IPC_ROUTES[member as keyof typeof OWNER_IPC_ROUTES], member).toBe('refuse');
    }
    expect(requests).toBe(0);
    expect(dispatched).toBe(0);
    expect(nativeCalls).toBe(0);
  } finally { undo(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});
