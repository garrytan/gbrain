/**
 * Unit tests for the gateway service capture. Hot-loop reads from
 * `getServices()` need to be predictable across openclaw runtime
 * restarts — captured on startup, cleared on shutdown, null-safe
 * for handlers that race with both.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  captureFromStartupEvent,
  getServices,
  resetServices,
} from "../src/gateway-services.js";

afterEach(() => {
  resetServices();
});

describe("captureFromStartupEvent", () => {
  test("captures cron from event.context.cron when shape matches", () => {
    const fakeCron = { list: async () => [] };
    captureFromStartupEvent({ context: { cron: fakeCron } });
    expect(getServices().cron).toBe(fakeCron);
  });

  test("falls back to event.context.deps.cron", () => {
    const fakeCron = { list: async () => [] };
    captureFromStartupEvent({ context: { deps: { cron: fakeCron } } });
    expect(getServices().cron).toBe(fakeCron);
  });

  test("rejects an object that doesn't quack like cron (no list fn)", () => {
    captureFromStartupEvent({ context: { cron: { add: () => {} } } });
    expect(getServices().cron).toBeNull();
  });

  test("rejects entirely-missing services without throwing", () => {
    captureFromStartupEvent({});
    captureFromStartupEvent({ context: {} });
    captureFromStartupEvent({ context: { deps: {} } });
    expect(getServices().cron).toBeNull();
  });

  test("captures session via .session or .sessions on context or deps", () => {
    const a = { list: async () => [] };
    captureFromStartupEvent({ context: { session: a } });
    expect(getServices().session).toBe(a);

    resetServices();
    const b = { messages: { list: async () => [] } };
    captureFromStartupEvent({ context: { sessions: b } });
    expect(getServices().session).toBe(b);

    resetServices();
    const c = { list: async () => [] };
    captureFromStartupEvent({ context: { deps: { session: c } } });
    expect(getServices().session).toBe(c);
  });

  test("a later capture overwrites an earlier one (gateway restart case)", () => {
    const first = { list: async () => [] };
    const second = { list: async () => [] };
    captureFromStartupEvent({ context: { cron: first } });
    captureFromStartupEvent({ context: { cron: second } });
    expect(getServices().cron).toBe(second);
  });
});

describe("resetServices", () => {
  test("clears every captured ref", () => {
    captureFromStartupEvent({
      context: { cron: { list: async () => [] }, session: { list: async () => [] } },
    });
    expect(getServices().cron).not.toBeNull();
    expect(getServices().session).not.toBeNull();

    resetServices();

    expect(getServices().cron).toBeNull();
    expect(getServices().session).toBeNull();
  });
});
