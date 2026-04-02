import { describe, it, expect, vi, beforeEach } from "vitest"
import CompareController from "controllers/odo_lab_compare_controller"

function createCompareController() {
  const singleRunView = document.createElement("div")
  const comparePanel = document.createElement("div")
  comparePanel.style.display = "none"

  const sidebarItems = [1, 2, 3].map(id => {
    const item = document.createElement("div")
    item.dataset.runId = String(id)
    const link = document.createElement("a")
    link.href = `/admin/odo/lab?run_id=${id}`
    link.scrollIntoView = vi.fn() // jsdom doesn't implement scrollIntoView
    item.appendChild(link)
    return item
  })

  const instance = new CompareController()
  instance.singleRunViewTarget = singleRunView
  instance.comparePanelTarget = comparePanel
  instance.sidebarItemTargets = sidebarItems
  instance.hasSingleRunViewTarget = true
  instance.hasComparePanelTarget = true
  instance.statusUrlValue = "/admin/odo/lab/run_status"
  instance.runIdValue = 1

  return { instance, singleRunView, comparePanel, sidebarItems }
}

describe("OdoLabCompareController", () => {
  describe("handleSidebarClick", () => {
    it("ignores non-shift clicks", () => {
      const { instance } = createCompareController()
      const event = { shiftKey: false }
      instance.handleSidebarClick(event)
      expect(instance.compareMode).toBeFalsy()
    })

    it("enters compare mode on shift+click", async () => {
      const { instance, singleRunView, comparePanel } = createCompareController()

      // Mock fetch for compare data
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          id: 1, run_type: "eval", status: "completed",
          voice_name: "Test Voice", scores: { averages: { pg_approval: 0.8 } }
        })
      })

      const item = document.createElement("div")
      item.dataset.runId = "2"
      const event = {
        shiftKey: true,
        target: item,
        preventDefault: vi.fn()
      }
      instance.handleSidebarClick(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(instance.compareMode).toBe(true)
    })
  })

  describe("exitCompareMode", () => {
    it("restores single run view and hides compare panel", () => {
      const { instance, singleRunView, comparePanel, sidebarItems } = createCompareController()
      instance.compareMode = true
      singleRunView.style.display = "none"
      comparePanel.style.display = "block"
      sidebarItems[0].querySelector("a").style.background = "#1565C0"

      instance.exitCompareMode()

      expect(instance.compareMode).toBe(false)
      expect(singleRunView.style.display).toBe("")
      expect(comparePanel.style.display).toBe("none")
      expect(sidebarItems[0].querySelector("a").style.background).toBe("")
    })
  })

  describe("renderScoreBars", () => {
    it("renders bars with correct percentages", () => {
      const instance = new CompareController()
      const html = instance.renderScoreBars({ pg_approval: 0.75, berkeley_reader: 0.50 })

      expect(html).toContain("75%")
      expect(html).toContain("50%")
    })

    it("uses green for high scores and yellow for medium", () => {
      const instance = new CompareController()
      const html = instance.renderScoreBars({ high: 0.80, medium: 0.55 })

      expect(html).toContain("#2E7D32") // green for 80%
      expect(html).toContain("#F57F17") // yellow for 55%
    })
  })

  describe("keyboard navigation", () => {
    it("skips when typing in input fields", () => {
      const { instance } = createCompareController()
      const event = {
        target: { tagName: "INPUT" },
        key: "ArrowDown",
        preventDefault: vi.fn()
      }
      instance._handleKeydown(event)
      expect(event.preventDefault).not.toHaveBeenCalled()
    })

    it("navigates sidebar on arrow down", () => {
      const { instance, sidebarItems } = createCompareController()
      // Make items "visible" (not display:none)
      sidebarItems.forEach(item => { item.style.display = "" })

      instance._navigateSidebar(1)
      expect(instance.focusedSidebarIndex).toBe(0)

      instance._navigateSidebar(1)
      expect(instance.focusedSidebarIndex).toBe(1)
    })

    it("clamps navigation at boundaries", () => {
      const { instance, sidebarItems } = createCompareController()
      sidebarItems.forEach(item => { item.style.display = "" })

      instance.focusedSidebarIndex = 2
      instance._navigateSidebar(1) // try to go past end
      expect(instance.focusedSidebarIndex).toBe(2)

      instance.focusedSidebarIndex = 0
      instance._navigateSidebar(-1) // try to go before start
      expect(instance.focusedSidebarIndex).toBe(0)
    })
  })

  describe("disconnect", () => {
    it("resets compare state", () => {
      const { instance } = createCompareController()
      instance.compareMode = true
      instance.compareRunA = 1
      instance.compareRunB = 2
      instance.focusedSidebarIndex = 3
      instance._handleKeydown = vi.fn()

      instance.disconnect()

      expect(instance.compareMode).toBe(false)
      expect(instance.compareRunA).toBeNull()
      expect(instance.compareRunB).toBeNull()
      expect(instance.focusedSidebarIndex).toBe(-1)
    })

    it("removes keydown listener", () => {
      const spy = vi.spyOn(document, "removeEventListener")
      const { instance } = createCompareController()
      const handler = vi.fn()
      instance._handleKeydown = handler

      instance.disconnect()

      expect(spy).toHaveBeenCalledWith("keydown", handler)
      spy.mockRestore()
    })
  })
})
