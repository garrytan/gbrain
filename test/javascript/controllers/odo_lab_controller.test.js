import { describe, it, expect, vi } from "vitest"
import OdoLabController from "controllers/odo_lab_controller"

function createController() {
  const instance = new OdoLabController()
  instance.runStatusValue = "pending"
  instance.statusUrlValue = "/admin/odo/lab/run_status"
  instance.runIdValue = 1
  return instance
}

describe("OdoLabController", () => {
  describe("statusLabel", () => {
    it("returns human labels for known statuses", () => {
      const ctrl = createController()
      expect(ctrl.statusLabel("pending")).toBe("Queued")
      expect(ctrl.statusLabel("generating")).toBe("Generating")
      expect(ctrl.statusLabel("running")).toBe("Running")
      expect(ctrl.statusLabel("completed")).toBe("Completed")
      expect(ctrl.statusLabel("failed")).toBe("Failed")
    })

    it("passes through unknown statuses", () => {
      const ctrl = createController()
      expect(ctrl.statusLabel("cancelled")).toBe("cancelled")
    })
  })

  describe("isInProgress", () => {
    it("returns true for in-progress statuses", () => {
      const ctrl = createController()
      for (const status of ["pending", "generating", "running"]) {
        ctrl.runStatusValue = status
        expect(ctrl.isInProgress()).toBe(true)
      }
    })

    it("returns false for terminal statuses", () => {
      const ctrl = createController()
      for (const status of ["completed", "failed"]) {
        ctrl.runStatusValue = status
        expect(ctrl.isInProgress()).toBe(false)
      }
    })
  })

  describe("formatElapsed", () => {
    it("returns '0s' when no startedAt", () => {
      const ctrl = createController()
      expect(ctrl.formatElapsed()).toBe("0s")
    })

    it("returns seconds for < 1 minute", () => {
      const ctrl = createController()
      ctrl.startedAt = Date.now() - 45000
      expect(ctrl.formatElapsed()).toBe("45s")
    })

    it("returns minutes and seconds for >= 1 minute", () => {
      const ctrl = createController()
      ctrl.startedAt = Date.now() - 135000 // 2m 15s
      expect(ctrl.formatElapsed()).toBe("2m 15s")
    })
  })

  describe("disconnect", () => {
    it("clears all intervals", () => {
      const ctrl = createController()
      ctrl.pollInterval = setInterval(() => {}, 9999)
      ctrl.elapsedInterval = setInterval(() => {}, 9999)
      ctrl.autoEvalPollInterval = setInterval(() => {}, 9999)

      const clearSpy = vi.spyOn(global, "clearInterval")
      ctrl.disconnect()

      expect(clearSpy).toHaveBeenCalledTimes(3)
      clearSpy.mockRestore()
    })
  })
})
