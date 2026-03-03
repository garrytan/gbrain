import { Controller } from "@hotwired/stimulus"

// Toggles visibility between Write and Generate panes.
// Supports both radio inputs and button-based segmented controls.
//
// Usage (segmented control):
//   <div data-controller="mode-switch">
//     <button data-action="mode-switch#switch" data-mode-switch-target-param="write" class="mode-segment active">Write</button>
//     <button data-action="mode-switch#switch" data-mode-switch-target-param="generate" class="mode-segment">Generate</button>
//     <div data-mode-switch-target="write">...</div>
//     <div data-mode-switch-target="generate" class="hidden">...</div>
//   </div>
export default class extends Controller {
  static targets = ["write", "generate"]

  switch(event) {
    const mode = event.params.target
    this.writeTarget.classList.toggle("hidden", mode !== "write")
    this.generateTarget.classList.toggle("hidden", mode !== "generate")

    // Update segmented control active state
    this.element.querySelectorAll('.mode-segment').forEach(seg => {
      seg.classList.toggle('active', seg.dataset.modeSwitchTargetParam === mode)
    })

    // Trigger fade-in animation on the visible pane
    const visible = mode === "write" ? this.writeTarget : this.generateTarget
    visible.classList.remove('mode-pane')
    void visible.offsetWidth // force reflow
    visible.classList.add('mode-pane')
  }
}
