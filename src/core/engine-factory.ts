import type { BrainEngine } from './engine.ts';
import type { EngineConfig } from './types.ts';
import { registerChatUsageSink, makeEngineChatUsageSink } from './ai/chat-usage.ts';
import { constructEngine } from './engine-construct.ts';

/**
 * Create an engine instance based on config.
 * Uses dynamic imports so PGLite WASM is never loaded for Postgres users.
 */
export async function createEngine(config: EngineConfig): Promise<BrainEngine> {
  const engine = await constructEngine(config);

  // A purge also removes the page writes an older release recorded for shadow mode, which hold the page's text.
  const { deleteRecordings, recordingsOf } = await import('../commands/shadow-home.ts');
  const recordings = recordingsOf(config);
  if (recordings) (await import('./belief/purge-record.ts')).onPurgeIntent(() => deleteRecordings(config), recordings);

  // #4218: route gateway.chat() usage accounting into this engine's
  // chat_usage_log. Every production engine flows through this factory, so
  // registering here covers CLI, MCP serve, and the minion worker without
  // per-caller wiring. #4480: registration is a STACK entry, deregistered on
  // engine.disconnect — a short-lived secondary engine (migrate target,
  // doctor probe) no longer permanently steals the ledger, and records never
  // route to a closed engine. Concurrent multi-engine attribution remains
  // top-of-stack best-effort; the sink is fail-open, so a not-yet-migrated
  // engine never breaks a chat call. An engine opened from settings never
  // comes through here (engine-open.ts): its sink is its own. #12783: an engine
  // whose first connect fails drops its entry, since no caller disconnects an
  // engine that never connected; a later connect that succeeds adds it again.
  const usageSink = makeEngineChatUsageSink(engine);
  let deregisterUsageSink: (() => void) | undefined = registerChatUsageSink(usageSink, engine);
  let connected = false;
  const leaveStack = () => {
    deregisterUsageSink?.();
    deregisterUsageSink = undefined;
    connected = false;
  };
  const origConnect = engine.connect.bind(engine);
  engine.connect = async (...args: Parameters<BrainEngine['connect']>): Promise<void> => {
    try {
      await origConnect(...args);
    } catch (error) {
      if (!connected) leaveStack();
      throw error;
    }
    connected = true;
    deregisterUsageSink ??= registerChatUsageSink(usageSink, engine);
  };
  const origDisconnect = engine.disconnect.bind(engine);
  engine.disconnect = async (): Promise<void> => {
    leaveStack();
    try {
      await usageSink.drain();
      await origDisconnect();
    } finally {
      // A connect that overlapped this close registered the engine it closed.
      leaveStack();
    }
  };

  return engine;
}
