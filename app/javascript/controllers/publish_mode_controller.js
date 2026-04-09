import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["option", "scheduler", "button"]

  connect() {
    this.toggle()
  }

  toggle() {
    const selected = this.element.querySelector('input[name="publish_mode"]:checked')?.value

    // Enable/disable scheduler
    if (this.hasSchedulerTarget) {
      this.schedulerTarget.disabled = selected !== "schedule"
      this.schedulerTarget.style.opacity = selected === "schedule" ? "1" : "0.5"
    }

    // Update button text
    if (this.hasButtonTarget) {
      this.buttonTarget.value = selected === "schedule" ? "Schedule" : "Publish"
    }

    // Highlight selected option
    this.optionTargets.forEach(option => {
      const isSelected = option.dataset.mode === selected
      option.style.borderColor = isSelected ? "var(--bridge)" : "var(--fog-dark)"
      option.style.background = isSelected ? "rgba(176, 74, 50, 0.05)" : "transparent"
    })
  }
}
