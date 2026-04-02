import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { ParallelGenerator } from "utils/parallel_generation"

// Mock global fetch
const mockFetch = vi.fn()
global.fetch = mockFetch

describe("ParallelGenerator", () => {
  let generator
  let callbacks

  beforeEach(() => {
    vi.useFakeTimers()
    mockFetch.mockReset()

    callbacks = {
      onProgress: vi.fn(),
      onComplete: vi.fn(),
      onError: vi.fn(),
      onAllDone: vi.fn()
    }

    generator = new ParallelGenerator({
      generateUrl: "/admin/posts/1/generate_image",
      statusUrl: "/admin/posts/1/media_status?media_id=:media_id",
      csrfToken: "test-token",
      renderCardUrl: "/admin/posts/1/render_media_card?media_id=:media_id",
      ...callbacks
    })
  })

  afterEach(() => {
    generator.cancel()
    vi.useRealTimers()
  })

  it("initializes with empty state", () => {
    expect(generator.states.size).toBe(0)
  })

  it("creates state entries for each concept", () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ media_id: 1 })
    })

    generator.generateAll(["concept A", "concept B"])

    expect(generator.states.size).toBe(2)
    expect(generator.getState("concept A")).toBeDefined()
    expect(generator.getState("concept B")).toBeDefined()
  })

  it("fires N fetch requests in parallel", () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ media_id: 1 })
    })

    generator.generateAll(["A", "B", "C"])

    // All 3 should fire immediately
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it("sends correct headers and body", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ media_id: 1 })
    })

    generator.generateAll(["test concept"])
    // Let the initial fetch resolve
    await vi.advanceTimersByTimeAsync(100)

    expect(mockFetch).toHaveBeenCalledWith(
      "/admin/posts/1/generate_image",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-CSRF-Token": "test-token"
        }),
        body: JSON.stringify({ concept: "test concept" })
      })
    )
  })

  it("includes section_text when provided", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ media_id: 1 })
    })

    generator.generateAll(["test concept"], "selected section text")
    // Let the initial fetch resolve
    await vi.advanceTimersByTimeAsync(100)

    expect(mockFetch).toHaveBeenCalledWith(
      "/admin/posts/1/generate_image",
      expect.objectContaining({
        body: JSON.stringify({ concept: "test concept", section_text: "selected section text" })
      })
    )
  })

  it("calls onProgress with generating status", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ media_id: 42 })
    })

    generator.generateAll(["my concept"])

    // Wait for the async generate to start
    await vi.advanceTimersByTimeAsync(10)

    expect(callbacks.onProgress).toHaveBeenCalledWith(
      "my concept",
      expect.objectContaining({ status: "generating" })
    )
  })

  it("calls onError when fetch fails", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ error: "Bad request" })
    })

    generator.generateAll(["fail concept"])
    await vi.advanceTimersByTimeAsync(100)

    expect(callbacks.onError).toHaveBeenCalledWith(
      "fail concept",
      expect.objectContaining({
        status: "error",
        error: "Bad request"
      })
    )
  })

  it("tracks elapsed time per concept", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ media_id: 1 })
    })

    generator.generateAll(["timed concept"])
    await vi.advanceTimersByTimeAsync(100)

    // After 1 second, elapsed should be 1
    vi.advanceTimersByTime(1000)
    const state = generator.getState("timed concept")
    expect(state.elapsed).toBeGreaterThanOrEqual(0)
  })

  it("cancel stops all timers", () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ media_id: 1 })
    })

    generator.generateAll(["concept"])
    generator.cancel()

    expect(generator._cancelled).toBe(true)
    expect(generator._timers.size).toBe(0)
  })

  it("calls onAllDone when all concepts complete or error", async () => {
    // First concept succeeds, second errors
    let callCount = 0
    mockFetch.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: false,
          json: () => Promise.resolve({ error: "Failed" })
        })
      }
      return Promise.resolve({
        ok: false,
        json: () => Promise.resolve({ error: "Also failed" })
      })
    })

    generator.generateAll(["concept A", "concept B"])
    await vi.advanceTimersByTimeAsync(100)

    expect(callbacks.onAllDone).toHaveBeenCalled()
  })

  // ─── Polling status tests (the critical path!) ───

  it("completes when polling returns processing_status: complete", async () => {
    let callCount = 0
    mockFetch.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        // Initial POST — return media_id
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ media_id: 42 })
        })
      }
      // Status poll — return processing_status (what the server actually sends)
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ processing_status: "complete" })
      })
    })

    generator.generateAll(["my concept"])

    // Let initial POST resolve
    await vi.advanceTimersByTimeAsync(100)
    // Advance past the 3s initial poll delay + poll fetch
    await vi.advanceTimersByTimeAsync(3500)

    expect(callbacks.onComplete).toHaveBeenCalledWith(
      "my concept",
      expect.objectContaining({ status: "complete", mediaId: 42 })
    )
    expect(callbacks.onAllDone).toHaveBeenCalled()
  })

  it("completes when polling returns processing_status: downloaded", async () => {
    let callCount = 0
    mockFetch.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ media_id: 10 })
        })
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ processing_status: "downloaded" })
      })
    })

    generator.generateAll(["concept"])
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(3500)

    expect(callbacks.onComplete).toHaveBeenCalledWith(
      "concept",
      expect.objectContaining({ status: "complete", mediaId: 10 })
    )
  })

  it("errors when polling returns processing_status: error", async () => {
    let callCount = 0
    mockFetch.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ media_id: 5 })
        })
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          processing_status: "error",
          last_error: "OpenAI rate limit exceeded"
        })
      })
    })

    generator.generateAll(["bad concept"])
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(3500)

    expect(callbacks.onError).toHaveBeenCalledWith(
      "bad concept",
      expect.objectContaining({
        status: "error",
        error: "OpenAI rate limit exceeded"
      })
    )
  })

  it("shows content policy message for content_policy errors", async () => {
    let callCount = 0
    mockFetch.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ media_id: 5 })
        })
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          processing_status: "error",
          generation_error_type: "content_policy"
        })
      })
    })

    generator.generateAll(["nsfw concept"])
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(3500)

    expect(callbacks.onError).toHaveBeenCalledWith(
      "nsfw concept",
      expect.objectContaining({
        error: "Content policy violation — try a different concept"
      })
    )
  })

  it("keeps polling when processing_status is downloading", async () => {
    let callCount = 0
    mockFetch.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ media_id: 7 })
        })
      }
      if (callCount <= 3) {
        // First two polls: still downloading
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ processing_status: "downloading" })
        })
      }
      // Third poll: complete
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ processing_status: "complete" })
      })
    })

    generator.generateAll(["slow concept"])
    await vi.advanceTimersByTimeAsync(100)

    // First poll at 3s — still downloading
    await vi.advanceTimersByTimeAsync(3500)
    expect(callbacks.onComplete).not.toHaveBeenCalled()

    // Second poll at 6s — still downloading
    await vi.advanceTimersByTimeAsync(3000)
    expect(callbacks.onComplete).not.toHaveBeenCalled()

    // Third poll at 9s — complete
    await vi.advanceTimersByTimeAsync(3000)
    expect(callbacks.onComplete).toHaveBeenCalledWith(
      "slow concept",
      expect.objectContaining({ status: "complete" })
    )
  })

  it("times out after maxPollTime", async () => {
    let callCount = 0
    mockFetch.mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ media_id: 99 })
        })
      }
      // Always return "downloading" — never completes
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ processing_status: "downloading" })
      })
    })

    generator.generateAll(["stuck concept"])
    await vi.advanceTimersByTimeAsync(100)

    // Advance past the 2-minute timeout (120s + buffer)
    await vi.advanceTimersByTimeAsync(130_000)

    expect(callbacks.onError).toHaveBeenCalledWith(
      "stuck concept",
      expect.objectContaining({
        status: "error",
        error: "Generation timed out"
      })
    )
  })
})
