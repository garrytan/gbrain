import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import SearchController from "controllers/search_controller"

function tick() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function buildHTML() {
  return `
    <div data-controller="search" data-search-url-value="/search.json" class="relative">
      <button type="button" data-action="click->search#toggle" data-search-target="toggle">
        Search
      </button>
      <div data-search-target="inputContainer" class="hidden">
        <input type="text" data-search-target="input"
               data-action="input->search#onInput keydown->search#onKeydown"
               placeholder="Search articles...">
      </div>
      <div data-search-target="results" class="hidden"></div>
    </div>
  `
}

describe("SearchController", () => {
  let application

  beforeEach(async () => {
    document.body.innerHTML = buildHTML()
    application = Application.start()
    application.register("search", SearchController)
    await tick()
  })

  afterEach(() => {
    application.stop()
    document.body.innerHTML = ""
  })

  function inputContainer() {
    return document.querySelector('[data-search-target="inputContainer"]')
  }

  function toggleButton() {
    return document.querySelector('[data-search-target="toggle"]')
  }

  function input() {
    return document.querySelector('[data-search-target="input"]')
  }

  describe("Cmd+K shortcut", () => {
    it("opens search and focuses input with Cmd+K", async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }))
      await tick()

      expect(inputContainer().classList.contains("hidden")).toBe(false)
      expect(toggleButton().classList.contains("hidden")).toBe(true)
      expect(document.activeElement).toBe(input())
    })

    it("opens search with Ctrl+K", async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }))
      await tick()

      expect(inputContainer().classList.contains("hidden")).toBe(false)
      expect(document.activeElement).toBe(input())
    })

    it("focuses input when already open", async () => {
      // Open first
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }))
      await tick()

      // Blur the input
      input().blur()
      expect(document.activeElement).not.toBe(input())

      // Cmd+K again should re-focus
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }))
      await tick()

      expect(inputContainer().classList.contains("hidden")).toBe(false)
      expect(document.activeElement).toBe(input())
    })

    it("does not open on plain K key", () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k" }))

      expect(inputContainer().classList.contains("hidden")).toBe(true)
      expect(toggleButton().classList.contains("hidden")).toBe(false)
    })

    it("prevents default browser behavior", () => {
      const event = new KeyboardEvent("keydown", {
        key: "k", metaKey: true, cancelable: true
      })
      document.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
    })

    it("closes with Escape after Cmd+K", async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }))
      await tick()
      expect(inputContainer().classList.contains("hidden")).toBe(false)

      // Escape via the input's keydown handler
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
      await tick()

      expect(inputContainer().classList.contains("hidden")).toBe(true)
      expect(toggleButton().classList.contains("hidden")).toBe(false)
    })
  })

  describe("listener cleanup", () => {
    it("removes global keydown listener on disconnect", async () => {
      // Get controller instance and manually disconnect
      const el = document.querySelector('[data-controller="search"]')
      const controller = application.getControllerForElementAndIdentifier(el, "search")

      // Verify it works before disconnect
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }))
      await tick()
      expect(inputContainer().classList.contains("hidden")).toBe(false)

      // Manually close and disconnect
      controller.close()
      controller.disconnect()

      // Now Cmd+K should have no effect
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }))
      await tick()

      expect(inputContainer().classList.contains("hidden")).toBe(true)
    })
  })
})
