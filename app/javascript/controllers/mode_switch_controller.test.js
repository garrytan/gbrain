import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import ModeSwitchController from "./mode_switch_controller"

describe("ModeSwitchController", () => {
  let application

  function buildHTML() {
    return `
      <div data-controller="mode-switch">
        <input type="radio" name="mode" value="write" checked
               data-action="mode-switch#switch"
               data-mode-switch-target-param="write">
        <input type="radio" name="mode" value="generate"
               data-action="mode-switch#switch"
               data-mode-switch-target-param="generate">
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

  it("switches to generate pane", () => {
    const generateRadio = document.querySelector('input[value="generate"]')
    generateRadio.click()

    const writePane = document.getElementById("write-pane")
    const generatePane = document.getElementById("generate-pane")
    expect(writePane.classList.contains("hidden")).toBe(true)
    expect(generatePane.classList.contains("hidden")).toBe(false)
  })

  it("switches back to write pane", () => {
    // Switch to generate first
    document.querySelector('input[value="generate"]').click()
    // Switch back
    document.querySelector('input[value="write"]').click()

    const writePane = document.getElementById("write-pane")
    const generatePane = document.getElementById("generate-pane")
    expect(writePane.classList.contains("hidden")).toBe(false)
    expect(generatePane.classList.contains("hidden")).toBe(true)
  })
})
