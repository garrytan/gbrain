import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTEXT_DISABLED_SENTINEL,
  CORE_INTERNAL_TURN_RULE,
  CORE_TURN_RULE,
  GBRAIN_TURN_RULE_PLUGIN_ID,
  createTurnRuleHandler,
  hasDisabledWorkspaceSentinel,
  isLegacyTurnRuleActive,
  isTurnSessionAllowed,
} from '../../packages/openclaw-plugin/src/turn-rule.ts';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-oc-turn-rule-'));
  temps.push(d);
  return d;
}

describe('isLegacyTurnRuleActive (single-owner yield logic)', () => {
  const activeConfig = {
    plugins: {
      load: { paths: ['/tmp/state/gbrain/gbrain-turn-rule'] },
      entries: {
        [GBRAIN_TURN_RULE_PLUGIN_ID]: {
          enabled: true,
          hooks: { allowConversationAccess: true },
        },
      },
    },
  };

  test('yields when gbrain-turn-rule is enabled, granted allowConversationAccess, and loaded', () => {
    expect(isLegacyTurnRuleActive(activeConfig)).toBe(true);
    expect(
      isLegacyTurnRuleActive({
        plugins: {
          installs: { [GBRAIN_TURN_RULE_PLUGIN_ID]: { source: 'path' } },
          entries: { [GBRAIN_TURN_RULE_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      }),
    ).toBe(true);
  });

  test('does NOT yield on stale/disabled/denied/ungranted/unloaded gbrain-turn-rule entries', () => {
    expect(isLegacyTurnRuleActive(undefined)).toBe(false);
    expect(isLegacyTurnRuleActive({ plugins: { enabled: false, ...activeConfig.plugins } })).toBe(false);
    expect(isLegacyTurnRuleActive({ plugins: { ...activeConfig.plugins, deny: [GBRAIN_TURN_RULE_PLUGIN_ID] } })).toBe(false);
    expect(isLegacyTurnRuleActive({ plugins: { ...activeConfig.plugins, allow: ['gbrain'] } })).toBe(false);
    expect(
      isLegacyTurnRuleActive({
        plugins: {
          load: { paths: ['/tmp/state/gbrain/gbrain-turn-rule'] },
          entries: { [GBRAIN_TURN_RULE_PLUGIN_ID]: { enabled: false, hooks: { allowConversationAccess: true } } },
        },
      }),
    ).toBe(false);
    expect(
      isLegacyTurnRuleActive({
        plugins: {
          load: { paths: ['/tmp/state/gbrain/gbrain-turn-rule'] },
          entries: { [GBRAIN_TURN_RULE_PLUGIN_ID]: { enabled: true } },
        },
      }),
    ).toBe(false);
    // Entry without load path or install record is a stale config stub, not an active plugin.
    expect(
      isLegacyTurnRuleActive({
        plugins: {
          entries: { [GBRAIN_TURN_RULE_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
      }),
    ).toBe(false);
  });
});

describe('isTurnSessionAllowed (fail-closed room/session privacy gate)', () => {
  test('allows owner DM / main sessions', () => {
    expect(isTurnSessionAllowed({}, { senderIsOwner: true, sessionKey: 'agent:main:main' })).toBe(true);
    expect(isTurnSessionAllowed({ channelContext: { chat: { type: 'dm' } } }, { senderIsOwner: true })).toBe(true);
  });

  test('denies non-owner senders, shared chat types, inter-session relays, non-owner audiences, and shared session keys', () => {
    expect(isTurnSessionAllowed({}, { senderIsOwner: false })).toBe(false);
    expect(isTurnSessionAllowed({ senderIsOwner: false }, { senderIsOwner: true })).toBe(false);
    for (const chatType of ['group', 'supergroup', 'channel', 'thread', 'room']) {
      expect(isTurnSessionAllowed({}, { channelContext: { chat: { type: chatType } } })).toBe(false);
    }
    expect(isTurnSessionAllowed({ memoryAudience: { kind: 'shared-channel' } }, {})).toBe(false);
    expect(isTurnSessionAllowed({}, { inputProvenance: { kind: 'inter_session' } })).toBe(false);
    for (const key of [
      'agent:main:telegram:group:123',
      'agent:main:slack:channel:C1',
      'agent:main:webhook:incoming',
      'agent:main:relay:foo',
    ]) {
      expect(isTurnSessionAllowed({}, { sessionKey: key })).toBe(false);
    }
    // Fail closed when event and ctx disagree on sessionKey.
    expect(isTurnSessionAllowed({ sessionKey: 'agent:main:main' }, { sessionKey: 'agent:other:main' })).toBe(false);
  });

  test('denies workspaces containing .gbrain-context-disabled sentinel', () => {
    const ws = tempDir();
    expect(hasDisabledWorkspaceSentinel(ws)).toBe(false);
    expect(isTurnSessionAllowed({}, { workspaceDir: ws })).toBe(true);
    writeFileSync(join(ws, CONTEXT_DISABLED_SENTINEL), '');
    expect(hasDisabledWorkspaceSentinel(ws)).toBe(true);
    expect(isTurnSessionAllowed({}, { workspaceDir: ws })).toBe(false);
  });
});

describe('createTurnRuleHandler', () => {
  test('returns CORE_TURN_RULE on owner turns and CORE_INTERNAL_TURN_RULE on internal_system turns', () => {
    let ready = false;
    let cfg: Record<string, unknown> = {};
    const handler = createTurnRuleHandler({
      enabled: true,
      isMcpReady: () => ready,
      getConfig: () => cfg,
    });

    // Silent until MCP is ready (zero disk I/O per turn).
    expect(handler({}, { senderIsOwner: true })).toBeUndefined();

    ready = true;
    expect(handler({}, { senderIsOwner: true })).toEqual({ prependContext: CORE_TURN_RULE });
    expect(handler({}, { senderIsOwner: true, inputProvenance: { kind: 'internal_system' } })).toEqual({
      prependContext: CORE_INTERNAL_TURN_RULE,
    });

    // Respects active legacy gbrain-turn-rule without double injection.
    cfg = {
      plugins: {
        load: { paths: ['/tmp/gbrain/gbrain-turn-rule'] },
        entries: { [GBRAIN_TURN_RULE_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
      },
    };
    expect(handler({}, { senderIsOwner: true })).toBeUndefined();
  });

  test('disabled handler returns undefined even when ready', () => {
    const handler = createTurnRuleHandler({
      enabled: false,
      isMcpReady: () => true,
      getConfig: () => ({}),
    });
    expect(handler({}, { senderIsOwner: true })).toBeUndefined();
  });
});
