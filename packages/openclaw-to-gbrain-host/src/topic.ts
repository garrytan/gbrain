/**
 * Channel topic helpers for harness agent presence.
 *
 * Mirrors the Elixir module `GBrain.Harnesses.AgentPresence`. Both
 * sides compose the topic via this helper instead of inlining the
 * literal — the format is a contract between this package (running
 * inside OpenClaw on the harness) and the GBrain Host's Phoenix
 * Channel router. A change here MUST be paired with a change to
 * `lib/gbrain/harnesses/agent_presence.ex` and its test fixtures.
 *
 * The Elixir round-trip tests pin the format from the server side
 * (see `test/gbrain/harnesses/agent_presence_test.exs`); this file's
 * tests pin it from the client side. If they ever disagree the wire
 * is broken — both should fail.
 */

/** Harness ids are positive integers. Reject everything else. */
export type HarnessId = number;

/** Compose the canonical agent-presence topic for a harness. */
export function topic(harnessId: HarnessId): string {
  if (!Number.isInteger(harnessId) || harnessId <= 0) {
    throw new TypeError(`harness id must be a positive integer, got: ${String(harnessId)}`);
  }
  return `harnesses:${harnessId}:agent`;
}

/**
 * Parse a topic string back to its brain id.
 * Returns null if the topic doesn't match the canonical shape — used
 * by tests, not by the live plugin (the plugin only ever emits, never
 * parses).
 */
export function harnessIdFromTopic(topicStr: string): HarnessId | null {
  if (typeof topicStr !== "string") {
    return null;
  }
  const match = /^harnesses:(\d+):agent$/.exec(topicStr);
  if (!match) {
    return null;
  }
  const id = Number(match[1]);
  if (!Number.isInteger(id) || id <= 0) {
    return null;
  }
  return id;
}
