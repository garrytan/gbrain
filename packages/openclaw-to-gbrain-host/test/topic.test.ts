import { describe, expect, test } from "bun:test";
import { harnessIdFromTopic, topic } from "../src/topic.js";

describe("topic()", () => {
  test("composes the canonical agent presence topic", () => {
    expect(topic(3)).toBe("harnesses:3:agent");
    expect(topic(42)).toBe("harnesses:42:agent");
    expect(topic(999_999)).toBe("harnesses:999999:agent");
  });

  test("topic format is locked — fixture for the Elixir side to match", () => {
    // If you change this, you must also update
    // GBrain.Harnesses.AgentPresence.topic/1 (lib/gbrain/harnesses/agent_presence.ex)
    // and re-run its tests. Each side pins the contract from its
    // perspective; both should fail if they disagree.
    expect(topic(1)).toBe("harnesses:1:agent");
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

describe("harnessIdFromTopic()", () => {
  test("round-trips a brain id", () => {
    for (const id of [1, 3, 42, 999_999]) {
      expect(harnessIdFromTopic(topic(id))).toBe(id);
    }
  });

  test("rejects topics with the wrong shape", () => {
    expect(harnessIdFromTopic("harnesses:3")).toBeNull();
    expect(harnessIdFromTopic("harnesses:3:machine")).toBeNull();
    expect(harnessIdFromTopic("harnesses:3:agent:extra")).toBeNull();
    expect(harnessIdFromTopic("not-our-shape")).toBeNull();
    expect(harnessIdFromTopic("")).toBeNull();
  });

  test("rejects non-integer brain ids", () => {
    expect(harnessIdFromTopic("harnesses:abc:agent")).toBeNull();
    expect(harnessIdFromTopic("harnesses::agent")).toBeNull();
    expect(harnessIdFromTopic("harnesses:3.14:agent")).toBeNull();
    expect(harnessIdFromTopic("harnesses:3abc:agent")).toBeNull();
  });

  test("rejects zero and negative ids", () => {
    expect(harnessIdFromTopic("harnesses:0:agent")).toBeNull();
    // The regex matches \d+ which doesn't include "-", so "-1" doesn't
    // match the shape at all — also null. Keep the test explicit.
    expect(harnessIdFromTopic("harnesses:-1:agent")).toBeNull();
  });

  test("rejects non-string input", () => {
    expect(harnessIdFromTopic(null as unknown as string)).toBeNull();
    expect(harnessIdFromTopic(undefined as unknown as string)).toBeNull();
    expect(harnessIdFromTopic(123 as unknown as string)).toBeNull();
  });
});
