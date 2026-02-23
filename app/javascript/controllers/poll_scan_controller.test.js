import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { Application } from "@hotwired/stimulus"
import PollScanController from "./poll_scan_controller"

function tick(ms = 0) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function buildHTML({ active = false, total = 3, rendered = 0 } = {}) {
  return `
    <div data-controller="poll-scan"
         data-poll-scan-url-value="/admin/ballotpedia_imports/1/import_status"
         data-poll-scan-active-value="${active}"
         data-poll-scan-total-value="${total}"
         data-poll-scan-rendered-value="${rendered}">
      <span data-poll-scan-target="statusBadge">Running</span>
      <span data-poll-scan-target="progress">0 of ${total} URLs</span>
      <div data-poll-scan-target="summaryStats"></div>
      <div data-poll-scan-target="errorMessage"></div>
      <div data-poll-scan-target="failedSection" style="display: none;">
        <span data-poll-scan-target="failedCount">0</span>
        <div data-poll-scan-target="failedContainer"></div>
      </div>
      <div data-poll-scan-target="passedSection" style="display: none;">
        <span data-poll-scan-target="passedCount">0</span>
        <div data-poll-scan-target="passedContainer"></div>
      </div>
    </div>
  `
}

function mockFetchResponse(data) {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve(data)
  })
}

describe("PollScanController", () => {
  let application

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  afterEach(() => {
    if (application) application.stop()
    document.body.innerHTML = ""
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function mount(opts = {}) {
    document.body.innerHTML = buildHTML(opts)
    application = Application.start()
    application.register("poll-scan", PollScanController)
    await vi.advanceTimersByTimeAsync(0)
  }

  function progress() {
    return document.querySelector('[data-poll-scan-target="progress"]')
  }

  function passedContainer() {
    return document.querySelector('[data-poll-scan-target="passedContainer"]')
  }

  function failedContainer() {
    return document.querySelector('[data-poll-scan-target="failedContainer"]')
  }

  function failedSection() {
    return document.querySelector('[data-poll-scan-target="failedSection"]')
  }

  function passedSection() {
    return document.querySelector('[data-poll-scan-target="passedSection"]')
  }

  function statusBadge() {
    return document.querySelector('[data-poll-scan-target="statusBadge"]')
  }

  // ── No-poll when inactive ──

  it("does not poll when active is false", async () => {
    global.fetch = vi.fn()
    await mount({ active: false })

    await vi.advanceTimersByTimeAsync(5000)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  // ── Starts polling when active ──

  it("starts polling immediately when active", async () => {
    global.fetch = mockFetchResponse({ status: "processing", results: [] })
    await mount({ active: true })

    // Initial poll fires on connect
    await vi.advanceTimersByTimeAsync(0)
    expect(global.fetch).toHaveBeenCalledWith(
      "/admin/ballotpedia_imports/1/import_status",
      expect.objectContaining({ headers: { "Accept": "application/json" } })
    )
  })

  // ── Updates progress ──

  it("updates progress text from poll response", async () => {
    global.fetch = mockFetchResponse({
      status: "processing",
      results: [
        { url: "http://example.com/1", status: "passed" },
        { url: "http://example.com/2", status: "passed" }
      ]
    })

    await mount({ active: true, total: 5 })
    await vi.advanceTimersByTimeAsync(0)

    expect(progress().textContent).toBe("2 of 5 URLs")
  })

  // ── Renders passed results ──

  it("renders passed result cards", async () => {
    global.fetch = mockFetchResponse({
      status: "processing",
      results: [
        {
          url: "http://example.com/page",
          page_title: "SF Mayor Race",
          status: "passed",
          races: [{ name: "Mayor", import_status: "created", candidates_imported: 3 }]
        }
      ]
    })

    await mount({ active: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(passedSection().style.display).toBe("")
    expect(passedContainer().innerHTML).toContain("SF Mayor Race")
    expect(passedContainer().innerHTML).toContain("OK")
  })

  // ── Renders failed results ──

  it("renders failed result cards", async () => {
    global.fetch = mockFetchResponse({
      status: "processing",
      results: [
        { url: "http://bad.com", status: "failed", error: "404 Not Found" }
      ]
    })

    await mount({ active: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(failedSection().style.display).toBe("")
    expect(failedContainer().innerHTML).toContain("Failed")
    expect(failedContainer().innerHTML).toContain("404 Not Found")
  })

  // ── Stops on complete ──

  it("stops polling and shows Complete badge on complete status", async () => {
    let callCount = 0
    global.fetch = vi.fn().mockImplementation(() => {
      callCount++
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          status: callCount === 1 ? "complete" : "processing",
          results: [],
          races_created: 5,
          candidates_created: 12,
          measures_created: 2
        })
      })
    })

    await mount({ active: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(statusBadge().innerHTML).toContain("Complete")

    // Advance past multiple poll intervals — should not fetch again
    const countAfterComplete = callCount
    await vi.advanceTimersByTimeAsync(10000)
    expect(callCount).toBe(countAfterComplete)
  })

  // ── Stops on disconnect ──

  it("stops polling on disconnect", async () => {
    global.fetch = mockFetchResponse({ status: "processing", results: [] })
    await mount({ active: true })

    // First poll
    await vi.advanceTimersByTimeAsync(0)
    const initialCount = global.fetch.mock.calls.length

    // Disconnect the controller
    const el = document.querySelector('[data-controller="poll-scan"]')
    const controller = application.getControllerForElementAndIdentifier(el, "poll-scan")
    controller.disconnect()

    // Advance timers past several poll intervals
    await vi.advanceTimersByTimeAsync(10000)
    expect(global.fetch.mock.calls.length).toBe(initialCount)
  })

  // ── Handles network errors ──

  it("continues polling on network error", async () => {
    let callCount = 0
    global.fetch = vi.fn().mockImplementation(() => {
      callCount++
      if (callCount === 1) return Promise.reject(new Error("Network error"))
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: "processing", results: [] })
      })
    })

    await mount({ active: true })

    // First poll fails
    await vi.advanceTimersByTimeAsync(0)
    expect(callCount).toBe(1)

    // Should still poll again after interval
    await vi.advanceTimersByTimeAsync(2000)
    expect(callCount).toBe(2)
  })

  // ── XSS prevention ──

  it("HTML-escapes content to prevent XSS", async () => {
    global.fetch = mockFetchResponse({
      status: "processing",
      results: [
        {
          url: "http://example.com",
          page_title: '<img src=x onerror=alert(1)>',
          status: "failed",
          error: '<script>alert("xss")</script>'
        }
      ]
    })

    await mount({ active: true })
    await vi.advanceTimersByTimeAsync(0)

    const html = failedContainer().innerHTML
    expect(html).not.toContain("<script>")
    expect(html).not.toContain("<img")
    expect(html).toContain("&lt;script&gt;")
  })
})
