import { expect, test } from 'bun:test';
import { KNOWN_CONFIG_KEYS, KNOWN_CONFIG_KEY_PREFIXES } from '../src/core/config.ts';
import { engineSchemaInput } from '../src/core/schema-pack/engine-resolution.ts';

test('the key consumed by the per-source pack tier passes config set validation', async () => {
  const known = (key: string) => KNOWN_CONFIG_KEYS.includes(key)
    || KNOWN_CONFIG_KEY_PREFIXES.some(prefix => key.startsWith(prefix));
  const key = 'schema_pack.source.ceramics';
  const input = await engineSchemaInput({
    getConfig: async name => name === key ? 'gbrain-recommended' : null,
  }, { sourceId: 'ceramics', remote: false });
  expect(input.perSourceDb?.get('ceramics')).toBe('gbrain-recommended');
  expect(known('schema_pack')).toBe(true);
  expect(known('schema_pack.sorce.ceramics')).toBe(false);
  expect(known(key)).toBe(true);
});
