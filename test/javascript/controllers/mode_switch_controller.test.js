import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import ModeSwitchController from "controllers/mode_switch_controller"

describe("ModeSwitchController", () => {
  let application

  // Updated to use button-based segmented control (matching new.html.erb redesign)
  function buildHTML() {
    return `
      <div data-controller="mode-switch">
        <button type="button" class="mode-segment active"
                data-action="mode-switch#switch"
                data-mode-switch-target-param="write">
          Write manually
        </button>
        <button type="button" class="mode-segment"
                data-action="mode-switch#switch"
                data-mode-switch-target-param="generate">
          Generate with AI
        </button>
        <div data-mode-switch-target="write" id="write-pane">Write content</div>
        <div data-mode-switch-target="generate" id="generate-pane" class="hidden">Generate content</div>
      </div>
    `
  }

  beforeEach(() => {
    document.body.innerHTML = buildHTML()
    application = Application.start()
    application.register("mode-switch", ModeSwitchController)
  })

  afterEach(() => {
    application.stop()
    document.body.innerHTML = ""
  })

  it("shows write pane by default", () => {
    const writePane = document.getElementById("write-pane")
    const generatePane = document.getElementById("generate-pane")
    expect(writePane.classList.contains("hidden")).toBe(false)
    expect(generatePane.classList.contains("hidden")).toBe(true)
  })

  it("switches to generate pane when generate button clicked", () => {
    const generateBtn = document.querySelector('[data-mode-switch-target-param="generate"]')
    generateBtn.click()

    const writePane = document.getElementById("write-pane")
    const generatePane = document.getElementById("generate-pane")
    expect(writePane.classList.contains("hidden")).toBe(true)
    expect(generatePane.classList.contains("hidden")).toBe(false)
  })

  it("switches back to write pane", () => {
    // Switch to generate first
    document.querySelector('[data-mode-switch-target-param="generate"]').click()
    // Switch back
    document.querySelector('[data-mode-switch-target-param="write"]').click()

    const writePane = document.getElementById("write-pane")
    const generatePane = document.getElementById("generate-pane")
    expect(writePane.classList.contains("hidden")).toBe(false)
    expect(generatePane.classList.contains("hidden")).toBe(true)
  })

  it("toggles active class on segmented control buttons", () => {
    const writeBtn = document.querySelector('[data-mode-switch-target-param="write"]')
    const generateBtn = document.querySelector('[data-mode-switch-target-param="generate"]')

    // Initially write is active
    expect(writeBtn.classList.contains("active")).toBe(true)
    expect(generateBtn.classList.contains("active")).toBe(false)

    // Click generate
    generateBtn.click()
    expect(writeBtn.classList.contains("active")).toBe(false)
    expect(generateBtn.classList.contains("active")).toBe(true)

    // Click write again
    writeBtn.click()
    expect(writeBtn.classList.contains("active")).toBe(true)
    expect(generateBtn.classList.contains("active")).toBe(false)
  })

  it("adds mode-pane class for fade animation", () => {
    const generateBtn = document.querySelector('[data-mode-switch-target-param="generate"]')
    generateBtn.click()

    const generatePane = document.getElementById("generate-pane")
    expect(generatePane.classList.contains("mode-pane")).toBe(true)
  })
})
