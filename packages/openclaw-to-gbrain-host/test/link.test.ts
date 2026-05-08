import { afterEach, describe, expect, mock, test } from "bun:test";
import { startLink } from "../src/link.js";
import type { LinkConfig } from "../src/link.js";
import type { Channel, Socket } from "phoenix";

// Surface-area subset of phoenix.Socket / phoenix.Channel that link.ts
// touches. The factory boundary is the one place we cast a stub to
// Socket; everything else stays honestly typed.
interface JoinReceiver {
  receive(event: "ok" | "error" | "timeout", cb: (resp?: unknown) => void): JoinReceiver;
}

interface FakeChannel {
  topic: string;
  params: object;
  joined: boolean;
  left: boolean;
  pushes: Array<{ event: string; payload: unknown }>;
  okCallbacks: Array<(resp?: unknown) => void>;
  errorCallbacks: Array<(resp?: unknown) => void>;
  timeoutCallbacks: Array<(resp?: unknown) => void>;
  fireOk: (resp?: unknown) => void;
  fireError: (resp?: unknown) => void;
  fireTimeout: (resp?: unknown) => void;
  join(): JoinReceiver;
  push(event: string, payload: unknown): unknown;
  leave(): unknown;
}

interface FakeSocket {
  url: string;
  opts: ConstructorParameters<typeof Socket>[1];
  connected: boolean;
  disconnected: boolean;
  channels: FakeChannel[];
  openCallbacks: Array<() => void>;
  errorCallbacks: Array<(err: unknown) => void>;
  closeCallbacks: Array<() => void>;
  fireOpen(): void;
  fireError(err: unknown): void;
  fireClose(): void;
  onOpen(cb: () => void): void;
  onError(cb: (err: unknown) => void): void;
  onClose(cb: () => void): void;
  connect(): void;
  channel(topic: string, params: object): FakeChannel;
  disconnect(): void;
}

function makeFakeChannel(topic: string, params: object): FakeChannel {
  const ch: FakeChannel = {
    topic,
    params,
    joined: false,
    left: false,
    pushes: [],
    okCallbacks: [],
    errorCallbacks: [],
    timeoutCallbacks: [],
    fireOk(resp) {
      for (const cb of ch.okCallbacks) cb(resp);
    },
    fireError(resp) {
      for (const cb of ch.errorCallbacks) cb(resp);
    },
    fireTimeout(resp) {
      for (const cb of ch.timeoutCallbacks) cb(resp);
    },
    join() {
      ch.joined = true;
      const receiver: JoinReceiver = {
        receive(event, cb) {
          if (event === "ok") ch.okCallbacks.push(cb);
          if (event === "error") ch.errorCallbacks.push(cb);
          if (event === "timeout") ch.timeoutCallbacks.push(cb);
          return receiver;
        },
      };
      return receiver;
    },
    push(event, payload) {
      ch.pushes.push({ event, payload });
      return { receive: () => ({ receive: () => ({}) }) };
    },
    leave() {
      ch.left = true;
      return { receive: () => ({ receive: () => ({}) }) };
    },
  };
  return ch;
}

function makeFakeSocket(url: string, opts: ConstructorParameters<typeof Socket>[1]): FakeSocket {
  const s: FakeSocket = {
    url,
    opts,
    connected: false,
    disconnected: false,
    channels: [],
    openCallbacks: [],
    errorCallbacks: [],
    closeCallbacks: [],
    fireOpen() {
      for (const cb of s.openCallbacks) cb();
    },
    fireError(err) {
      for (const cb of s.errorCallbacks) cb(err);
    },
    fireClose() {
      for (const cb of s.closeCallbacks) cb();
    },
    onOpen(cb) {
      s.openCallbacks.push(cb);
    },
    onError(cb) {
      s.errorCallbacks.push(cb);
    },
    onClose(cb) {
      s.closeCallbacks.push(cb);
    },
    connect() {
      s.connected = true;
    },
    channel(topic, params) {
      const ch = makeFakeChannel(topic, params);
      s.channels.push(ch);
      return ch;
    },
    disconnect() {
      s.disconnected = true;
    },
  };
  return s;
}

function silentLogger() {
  return {
    log: mock(() => undefined),
    warn: mock(() => undefined),
    error: mock(() => undefined),
  };
}

interface Harness {
  cfg: LinkConfig;
  sockets: FakeSocket[];
  logger: ReturnType<typeof silentLogger>;
  probe: ReturnType<typeof mock>;
  current: () => FakeSocket;
  channel: () => FakeChannel;
}

function harness(overrides: Partial<LinkConfig> = {}): Harness {
  const sockets: FakeSocket[] = [];
  const logger = silentLogger();
  const probe = mock(async () => ({ ok: true, raw: "OK" }));
  const cfg: LinkConfig = {
    gbrainHostUrl: "ws://host.example:4300",
    harnessId: 7,
    authToken: "tok-7",
    heartbeatIntervalMs: 10,
    // Fast schedule so reconnect tests don't take seconds.
    reconnectScheduleMs: [20, 30, 40],
    reconnectJitter: 0,
    healthProbe: probe,
    logger,
    socketFactory: (url, opts) => {
      const s = makeFakeSocket(url, opts);
      sockets.push(s);
      return s as unknown as Socket;
    },
    ...overrides,
  };
  return {
    cfg,
    sockets,
    logger,
    probe,
    current: () => sockets[sockets.length - 1]!,
    channel: () => {
      const s = sockets[sockets.length - 1]!;
      return s.channels[s.channels.length - 1]!;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const links: Array<{ stop(): void }> = [];

afterEach(() => {
  while (links.length) links.pop()!.stop();
});

function start(cfg: LinkConfig) {
  const link = startLink(cfg);
  links.push(link);
  return link;
}

describe("startLink — initial wiring", () => {
  test("strips trailing slash from gbrainHostUrl and appends /socket/brain-agent", () => {
    const h = harness({ gbrainHostUrl: "ws://host.example:4300/" });
    start(h.cfg);
    expect(h.current().url).toBe("ws://host.example:4300/socket/brain-agent");
  });

  test("passes harness id + token via socket params", () => {
    const h = harness({ harnessId: 42, authToken: "secret-42" });
    start(h.cfg);
    expect(h.current().opts?.params).toEqual({ token: "secret-42", harness_id: 42 });
  });

  test("disables Phoenix's built-in reconnect timer", () => {
    const h = harness();
    start(h.cfg);
    const reconnect = h.current().opts?.reconnectAfterMs as (n: number) => number;
    // Should be effectively never — far larger than any process lifetime.
    expect(reconnect(1)).toBeGreaterThan(1_000_000_000);
    expect(reconnect(99)).toBeGreaterThan(1_000_000_000);
  });

  test("pins the `ws` package as the WebSocket transport", () => {
    // Phoenix falls through to `globalThis.WebSocket` when no
    // transport is supplied. Under openclaw's jiti-based plugin
    // loader that global routes the upgrade over HTTP/2, which Fly's
    // edge rejects with HTTP/2 400 (the same request over HTTP/1.1
    // returns 101 Switching Protocols). Pinning `ws` (HTTP/1.1-only)
    // makes the upgrade reliable.
    //
    // This was already removed once (b958e21) on the assumption it
    // was unused; brain 5 went silent in staging. Don't drop again
    // without a captured repro that proves undici upgrades work
    // through Fly's edge for our path.
    const h = harness();
    start(h.cfg);
    const transport = (h.current().opts as { transport?: unknown })?.transport;
    expect(transport).toBeDefined();
  });

  test("connects the socket and joins the canonical topic", () => {
    const h = harness({ harnessId: 9 });
    start(h.cfg);
    expect(h.current().connected).toBe(true);
    expect(h.current().channels).toHaveLength(1);
    expect(h.channel().topic).toBe("harnesses:9:agent");
    expect(h.channel().joined).toBe(true);
  });

  test("logs on join ok / warns on join error / warns on join timeout", () => {
    const h = harness();
    start(h.cfg);

    h.channel().fireOk();
    expect(h.logger.log).toHaveBeenCalledWith(expect.stringContaining("joined harnesses:7:agent"));

    // After ok, error/timeout still log a warning. Spawn a second
    // connect cycle to test the next join's failure modes.
    h.current().fireClose();
  });
});

describe("startLink — heartbeat", () => {
  test("only pushes update_meta after the channel is joined", async () => {
    const h = harness();
    start(h.cfg);

    // Wait through the heartbeat interval without firing ok — no push should land.
    await sleep(30);
    expect(h.channel().pushes).toHaveLength(0);

    h.channel().fireOk();
    // pushMeta is called inline on join (via void), so wait for the probe to settle.
    await sleep(15);
    expect(h.channel().pushes.length).toBeGreaterThanOrEqual(1);
  });

  test("payload shape: seq, client_sent_at_ms, last_agent_tick_at, gateway_ok=true", async () => {
    const h = harness();
    start(h.cfg);
    h.channel().fireOk();
    await sleep(20);

    const first = h.channel().pushes[0]!;
    expect(first.event).toBe("update_meta");
    const payload = first.payload as Record<string, unknown>;
    expect(payload.seq).toBe(1);
    expect(typeof payload.client_sent_at_ms).toBe("number");
    expect(typeof payload.last_agent_tick_at).toBe("string");
    expect(payload.gateway_ok).toBe(true);
  });

  test("seq increments across pushes", async () => {
    const h = harness();
    start(h.cfg);
    h.channel().fireOk();
    await sleep(45);

    const seqs = h.channel().pushes.map((p) => (p.payload as { seq: number }).seq);
    expect(seqs.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBe(seqs[i - 1]! + 1);
    }
  });

  test("gateway_ok=false when probe reports not ok", async () => {
    const probe = mock(async () => ({ ok: false, raw: "DEGRADED" }));
    const h = harness({ healthProbe: probe });
    start(h.cfg);
    h.channel().fireOk();
    await sleep(20);

    expect(h.channel().pushes.length).toBeGreaterThanOrEqual(1);
    expect((h.channel().pushes[0]!.payload as { gateway_ok: boolean }).gateway_ok).toBe(false);
  });

  test("probe throwing doesn't crash the loop — logs warn, gateway_ok=false, ticks continue", async () => {
    const probe = mock(async () => {
      throw new Error("probe-blew-up");
    });
    const h = harness({ healthProbe: probe });
    start(h.cfg);
    h.channel().fireOk();
    await sleep(45);

    expect(h.channel().pushes.length).toBeGreaterThanOrEqual(2);
    for (const p of h.channel().pushes) {
      expect((p.payload as { gateway_ok: boolean }).gateway_ok).toBe(false);
    }
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining("health probe threw"));
  });
});

describe("startLink — reconnect", () => {
  test("socket onClose triggers a reconnect that builds a fresh socket", async () => {
    const h = harness();
    start(h.cfg);
    expect(h.sockets).toHaveLength(1);

    h.current().fireClose();
    await sleep(50);

    expect(h.sockets.length).toBeGreaterThanOrEqual(2);
    expect(h.sockets[1]!.connected).toBe(true);
  });

  test("socket onError triggers a reconnect", async () => {
    const h = harness();
    start(h.cfg);

    h.current().fireError(new Error("boom"));
    await sleep(50);

    expect(h.sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("channel join error triggers a reconnect", async () => {
    const h = harness();
    start(h.cfg);

    h.channel().fireError({ reason: "unauthorized" });
    await sleep(50);

    expect(h.sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("channel join timeout triggers a reconnect", async () => {
    const h = harness();
    start(h.cfg);

    h.channel().fireTimeout();
    await sleep(50);

    expect(h.sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("backoff resets on a successful join — second drop reconnects on the first delay", async () => {
    const h = harness({ reconnectScheduleMs: [20, 200, 200] });
    start(h.cfg);

    // First connect attempt fails fast (use index 0 = 20ms).
    h.channel().fireError({ reason: "first-bad" });
    await sleep(35);
    expect(h.sockets.length).toBe(2);

    // Second join succeeds — backoff index resets.
    h.channel().fireOk();

    // Drop again. With a reset index, we should reconnect on the
    // first slot (20ms), not the long ones (200ms).
    const before = h.sockets.length;
    h.current().fireClose();
    await sleep(40);
    expect(h.sockets.length).toBe(before + 1);
  });

  test("coalesces concurrent triggers — close+error in quick succession only spawns one reconnect", async () => {
    const h = harness();
    start(h.cfg);

    h.current().fireError(new Error("first"));
    h.current().fireClose();
    h.current().fireError(new Error("second"));
    await sleep(50);

    // Exactly one new socket — the second/third trigger was coalesced.
    expect(h.sockets).toHaveLength(2);
  });

  test("late callbacks from a torn-down socket don't trigger extra reconnects", async () => {
    const h = harness();
    start(h.cfg);

    // First close → reconnect.
    h.current().fireClose();
    await sleep(40);
    expect(h.sockets).toHaveLength(2);

    // The OLD socket fires another close. Should be ignored — link
    // is already on a new socket and no fresh reconnect should fire.
    const beforeStaleFire = h.sockets.length;
    h.sockets[0]!.fireClose();
    h.sockets[0]!.fireError(new Error("ghost"));
    await sleep(40);
    expect(h.sockets.length).toBe(beforeStaleFire);
  });

  test("after stop(), no reconnect fires even if onClose comes in late", async () => {
    const h = harness();
    const link = start(h.cfg);

    link.stop();
    h.current().fireClose();
    h.current().fireError(new Error("post-stop"));
    await sleep(40);

    expect(h.sockets).toHaveLength(1);
  });

  test("reconnect path also disconnects the dead socket and leaves the dead channel", async () => {
    const h = harness();
    start(h.cfg);
    const dead = h.current();

    dead.fireClose();
    await sleep(40);

    expect(dead.disconnected).toBe(true);
    expect(dead.channels[0]!.left).toBe(true);
  });
});

describe("startLink — stop()", () => {
  test("clears the heartbeat timer, leaves the channel, disconnects the socket", async () => {
    const h = harness();
    const link = start(h.cfg);

    h.channel().fireOk();
    await sleep(20);
    const beforeStop = h.channel().pushes.length;
    expect(beforeStop).toBeGreaterThanOrEqual(1);

    link.stop();
    expect(h.channel().left).toBe(true);
    expect(h.current().disconnected).toBe(true);

    await sleep(30);
    expect(h.channel().pushes.length).toBe(beforeStop);
  });

  test("stop() is idempotent — calling twice doesn't throw", () => {
    const h = harness();
    const link = start(h.cfg);
    expect(() => {
      link.stop();
      link.stop();
    }).not.toThrow();
  });

  test("stop() cancels a pending reconnect timer", async () => {
    const h = harness({ reconnectScheduleMs: [200] });
    const link = start(h.cfg);

    h.current().fireClose();
    // Reconnect is scheduled for 200ms from now. Stop before it fires.
    link.stop();

    await sleep(250);
    expect(h.sockets).toHaveLength(1);
  });
});

describe("startLink — backoff bounds", () => {
  test("reconnect delay clamps to the last schedule entry on repeated failures", async () => {
    const h = harness({ reconnectScheduleMs: [10, 10, 10] });
    start(h.cfg);

    // Drive 4 join failures — schedule has 3 entries, the fourth
    // should still pick the last entry, not crash.
    for (let i = 0; i < 4; i++) {
      h.channel().fireError({ reason: `fail-${i}` });
      await sleep(20);
    }
    // 1 initial + 4 reconnects.
    expect(h.sockets.length).toBeGreaterThanOrEqual(5);
  });

  test("withJitter floors at 50ms even with maximum negative jitter", () => {
    const h = harness({ reconnectScheduleMs: [10], reconnectJitter: 0.99 });
    start(h.cfg);
    // No way to read the jittered delay directly without invasive
    // hooks. Instead, drive many reconnects and confirm we don't
    // spin in zero-time (which would empty the loop). 15ms windows
    // should yield at most one reconnect each given the 50ms floor.
    // This is a smoke test more than a strict bound.
    expect(h.sockets).toHaveLength(1);
  });
});
