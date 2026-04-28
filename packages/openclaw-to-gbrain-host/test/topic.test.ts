import { describe, expect, test } from "bun:test";
import { brainIdFromTopic, topic } from "../src/topic.js";

describe("topic()", () => {
  test("composes the canonical agent presence topic", () => {
    expect(topic(3)).toBe("brains:3:agent");
    expect(topic(42)).toBe("brains:42:agent");
    expect(topic(999_999)).toBe("brains:999999:agent");
  });

  test("topic format is locked — fixture for the Elixir side to match", () => {
    // If you change this, you must also update
    // GBrain.Brains.AgentPresence.topic/1 (lib/gbrain/brains/agent_presence.ex)
    // and re-run its tests. Each side pins the contract from its
    // perspective; both should fail if they disagree.
    expect(topic(1)).toBe("brains:1:agent");
  });

  test("rejects non-positive integers", () => {
    expect(() => topic(0)).toThrow(TypeError);
    expect(() => topic(-1)).toThrow(TypeError);
  });

  test("rejects non-integer numbers", () => {
    expect(() => topic(3.14)).toThrow(TypeError);
    expect(() => topic(NaN)).toThrow(TypeError);
    expect(() => topic(Infinity)).toThrow(TypeError);
  });

  test("rejects non-numbers", () => {
    expect(() => topic("3" as unknown as number)).toThrow(TypeError);
    expect(() => topic(null as unknown as number)).toThrow(TypeError);
    expect(() => topic(undefined as unknown as number)).toThrow(TypeError);
  });
});

describe("brainIdFromTopic()", () => {
  test("round-trips a brain id", () => {
    for (const id of [1, 3, 42, 999_999]) {
      expect(brainIdFromTopic(topic(id))).toBe(id);
    }
  });

  test("rejects topics with the wrong shape", () => {
    expect(brainIdFromTopic("brains:3")).toBeNull();
    expect(brainIdFromTopic("brains:3:machine")).toBeNull();
    expect(brainIdFromTopic("brains:3:agent:extra")).toBeNull();
    expect(brainIdFromTopic("not-our-shape")).toBeNull();
    expect(brainIdFromTopic("")).toBeNull();
  });

  test("rejects non-integer brain ids", () => {
    expect(brainIdFromTopic("brains:abc:agent")).toBeNull();
    expect(brainIdFromTopic("brains::agent")).toBeNull();
    expect(brainIdFromTopic("brains:3.14:agent")).toBeNull();
    expect(brainIdFromTopic("brains:3abc:agent")).toBeNull();
  });

  test("rejects zero and negative ids", () => {
    expect(brainIdFromTopic("brains:0:agent")).toBeNull();
    // The regex matches \d+ which doesn't include "-", so "-1" doesn't
    // match the shape at all — also null. Keep the test explicit.
    expect(brainIdFromTopic("brains:-1:agent")).toBeNull();
  });

  test("rejects non-string input", () => {
    expect(brainIdFromTopic(null as unknown as string)).toBeNull();
    expect(brainIdFromTopic(undefined as unknown as string)).toBeNull();
    expect(brainIdFromTopic(123 as unknown as string)).toBeNull();
  });
});
