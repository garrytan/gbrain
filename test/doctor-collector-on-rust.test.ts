/** `gbrain doctor` on the opt-in rust-next engine names a source that gbrain doesn't read there yet, so nobody takes a quiet source for one without news. */
import { expect, test } from 'bun:test';
import { notReadHere } from '../src/commands/doctor/checks/rust-engine.ts';
import { collectorSourceConfig } from '../src/core/connectors/collector-config.ts';

test('a moved source that only the other engines read is named, and no other', async () => {
  const configs: Record<string, Record<string, unknown>> = {
    team: {}, mail: { kind: 'google', g_account: 'alice@example.com' },
    chats: collectorSourceConfig({ account: { service: 'slack', id: 'T1:U1', label: 'Example' }, ownerOnly: true, settings: {} }),
  };
  const says = await notReadHere(['team', 'mail', 'chats', 'asleep'], async id => configs[id] ?? Promise.reject(new Error('no answer')));
  expect(says).toHaveLength(1);
  expect(says[0]).toStartWith('chats: gbrain doesn\'t read slack on the Rust engine yet, so nothing new comes into this source');
  expect(says[0]).toContain('`gbrain engine back`');
});
