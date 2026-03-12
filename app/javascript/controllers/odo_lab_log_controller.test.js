import { describe, it, expect, vi, beforeEach } from "vitest"
import LogController from "./odo_lab_log_controller"

function createLogController() {
  const logPanel = document.createElement("div")
  logPanel.style.display = "none"
  const logContent = document.createElement("pre")
  logContent.textContent = ""
  // Mock scroll properties
  Object.defineProperties(logContent, {
    scrollHeight: { get: () => 100, configurable: true },
    scrollTop: { get: () => 70, set: vi.fn(), configurable: true },
    clientHeight: { get: () => 30, configurable: true }
  })

  const instance = new LogController()
  instance.logPanelTarget = logPanel
  instance.logContentTarget = logContent
  instance.hasLogPanelTarget = true
  instance.hasLogContentTarget = true
  instance.logUrlValue = "/admin/odo/lab/run_log"
  instance.runIdValue = 42

  return { instance, logPanel, logContent }
}

describe("OdoLabLogController", () => {
  describe("appendLog", () => {
    it("appends text to log content", () => {
      const { instance, logContent } = createLogController()
      logContent.textContent = "line 1\n"
      instance.appendLog("line 2\n")
      expect(logContent.textContent).toBe("line 1\nline 2\n")
    })

    it("shows the log panel", () => {
      const { instance, logPanel } = createLogController()
      expect(logPanel.style.display).toBe("none")
      instance.appendLog("hello")
      expect(logPanel.style.display).toBe("block")
    })
  })

  describe("showFinalLog", () => {
    it("falls back to generation_response when log is empty", () => {
      const { instance, logContent, logPanel } = createLogController()
      instance.showFinalLog({ generation_response: "stored output" })
      expect(logContent.textContent).toBe("stored output")
      expect(logPanel.style.display).toBe("block")
    })

    it("keeps existing log content when already populated", () => {
      const { instance, logContent } = createLogController()
      logContent.textContent = "live streamed content"
      instance.showFinalLog({ generation_response: "stored output" })
      expect(logContent.textContent).toBe("live streamed content")
    })

    it("does nothing when no generation_response", () => {
      const { instance, logContent } = createLogController()
      instance.showFinalLog({})
      expect(logContent.textContent).toBe("")
    })
  })

  describe("_copyWithFeedback", () => {
    it("copies text to clipboard and shows feedback", async () => {
      const { instance } = createLogController()
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.assign(navigator, { clipboard: { writeText } })

      const btn = document.createElement("button")
      btn.textContent = "Copy"

      instance._copyWithFeedback("test text", btn)
      expect(writeText).toHaveBeenCalledWith("test text")

      // Wait for promise
      await vi.waitFor(() => {
        expect(btn.textContent).toBe("Copied!")
      })
    })
  })

  describe("pollLog", () => {
    it("fetches log content and appends it", async () => {
      const { instance, logContent } = createLogController()

      const mockResponse = {
        ok: true,
        json: vi.fn().mockResolvedValue({ content: "new log line\n", offset: 100 })
      }
      global.fetch = vi.fn().mockResolvedValue(mockResponse)

      instance.logPollOffset = 0
      await instance.pollLog()

      expect(global.fetch).toHaveBeenCalledWith(
        "/admin/odo/lab/run_log?run_id=42&offset=0",
        { headers: { "Accept": "application/json" } }
      )
      expect(logContent.textContent).toContain("new log line")
      expect(instance.logPollOffset).toBe(100)
    })

    it("clears placeholder on first real content", async () => {
      const { instance, logContent } = createLogController()
      instance.logWaiting = true
      logContent.textContent = "Waiting for eval output...\n"

      const mockResponse = {
        ok: true,
        json: vi.fn().mockResolvedValue({ content: "real output\n", offset: 50 })
      }
      global.fetch = vi.fn().mockResolvedValue(mockResponse)

      instance.logPollOffset = 0
      await instance.pollLog()

      expect(logContent.textContent).toBe("real output\n")
      expect(instance.logWaiting).toBe(false)
    })
  })
})
