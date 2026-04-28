/**
 * Channel topic helpers for brain agent presence.
 *
 * Mirrors the Elixir module `GBrain.Brains.AgentPresence`. Both
 * sides compose the topic via this helper instead of inlining the
 * literal — the format is a contract between this package (running
 * inside OpenClaw on the brain) and the GBrain Host's Phoenix
 * Channel router. A change here MUST be paired with a change to
 * `lib/gbrain/brains/agent_presence.ex` and its test fixtures.
 *
 * The Elixir round-trip tests pin the format from the server side
 * (see `test/gbrain/brains/agent_presence_test.exs`); this file's
 * tests pin it from the client side. If they ever disagree the wire
 * is broken — both should fail.
 */

/** Brain ids are positive integers. Reject everything else. */
export type BrainId = number;

/** Compose the canonical agent-presence topic for a brain. */
export function topic(brainId: BrainId): string {
  if (!Number.isInteger(brainId) || brainId <= 0) {
    throw new TypeError(`brain id must be a positive integer, got: ${String(brainId)}`);
  }
  return `brains:${brainId}:agent`;
}

/**
 * Parse a topic string back to its brain id.
 * Returns null if the topic doesn't match the canonical shape — used
 * by tests, not by the live plugin (the plugin only ever emits, never
 * parses).
 */
export function brainIdFromTopic(topicStr: string): BrainId | null {
  if (typeof topicStr !== "string") {
    return null;
  }
  const match = /^brains:(\d+):agent$/.exec(topicStr);
  if (!match) {
    return null;
  }
  const id = Number(match[1]);
  if (!Number.isInteger(id) || id <= 0) {
    return null;
  }
  return id;
}
