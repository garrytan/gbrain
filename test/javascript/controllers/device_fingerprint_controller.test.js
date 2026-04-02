import { describe, it, expect, vi, beforeEach } from "vitest"
import DeviceFingerprintController from "controllers/device_fingerprint_controller"

describe("DeviceFingerprintController", () => {
  let controller

  beforeEach(() => {
    controller = new DeviceFingerprintController()
  })

  describe("sha256", () => {
    it("returns a 64-character hex string", async () => {
      const result = await controller.sha256("hello world")
      expect(result).toMatch(/^[0-9a-f]{64}$/)
    })

    it("produces consistent hashes for the same input", async () => {
      const hash1 = await controller.sha256("test input")
      const hash2 = await controller.sha256("test input")
      expect(hash1).toBe(hash2)
    })

    it("produces different hashes for different inputs", async () => {
      const hash1 = await controller.sha256("input A")
      const hash2 = await controller.sha256("input B")
      expect(hash1).not.toBe(hash2)
    })
  })

  describe("canvasHash", () => {
    it("returns a 64-character hex string when canvas is available", async () => {
      // jsdom doesn't implement canvas getContext — mock it
      const original = document.createElement.bind(document)
      document.createElement = vi.fn((tag) => {
        const el = original(tag)
        if (tag === "canvas") {
          el.getContext = () => ({
            textBaseline: "",
            font: "",
            fillStyle: "",
            fillRect: vi.fn(),
            fillText: vi.fn()
          })
          el.toDataURL = () => "data:image/png;base64,mockcanvasdata"
        }
        return el
      })

      const result = await controller.canvasHash()
      expect(result).toMatch(/^[0-9a-f]{64}$/)

      document.createElement = original
    })

    it("returns null when canvas is unavailable", async () => {
      const original = document.createElement.bind(document)
      document.createElement = vi.fn((tag) => {
        if (tag === "canvas") throw new Error("canvas not supported")
        return original(tag)
      })

      const result = await controller.canvasHash()
      expect(result).toBeNull()

      document.createElement = original
    })
  })

  describe("hashComponents", () => {
    it("returns a 64-character hex string", async () => {
      const components = { screen: "1920x1080", platform: "MacIntel" }
      const result = await controller.hashComponents(components)
      expect(result).toMatch(/^[0-9a-f]{64}$/)
    })

    it("produces same hash regardless of key order", async () => {
      const hash1 = await controller.hashComponents({ a: "1", b: "2" })
      const hash2 = await controller.hashComponents({ b: "2", a: "1" })
      expect(hash1).toBe(hash2)
    })
  })
})
