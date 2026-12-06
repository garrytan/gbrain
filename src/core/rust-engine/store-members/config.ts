
import { storeCall, type StoreMember } from './common.ts';

export const getConfig: StoreMember<[key: string], string | null> = (brain, key) =>
  storeCall({ member: 'getConfig' }, () => brain.getConfig(key));

/** The reserved policy and brain-first keys (#10304) refuse outside an owner-confirmed command, as PGLite and Postgres refuse them. */
export const setConfig: StoreMember<[key: string, value: string], void> = async (brain, key, value) => {
  await storeCall({ member: 'setConfig' }, () => brain.setConfig(key, value));
};

export const unsetConfig: StoreMember<[key: string], number> = (brain, key) =>
  storeCall({ member: 'unsetConfig' }, () => brain.unsetConfig(key));

export const listConfigKeys: StoreMember<[prefix: string], string[]> = (brain, prefix) =>
  storeCall({ member: 'listConfigKeys' }, () => brain.listConfigKeys(prefix));

export const getAllConfig: StoreMember<[], Record<string, string>> = (brain) =>
  storeCall({ member: 'getAllConfig' }, () => brain.getAllConfig());

/**
 * `forShare` is accepted and ignored: each store call is one store write transaction and one process owns the brain,
 * so no other writer can change a config row before the caller's transaction ends (the lock FOR SHARE takes elsewhere).
 */
export const getConfigValues: StoreMember<[keys: readonly string[], opts?: { forShare?: boolean }], Array<{ key: string; value: string }>> = (brain, keys) =>
  storeCall({ member: 'getConfigValues' }, () => brain.getConfigValues([...keys]));
