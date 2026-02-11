import { Controller } from "@hotwired/stimulus"

// Toggles visibility between Write and Generate panes based on radio selection.
// Usage:
//   <div data-controller="mode-switch">
//     <input type="radio" data-action="mode-switch#switch" data-mode-switch-target-param="write">
//     <input type="radio" data-action="mode-switch#switch" data-mode-switch-target-param="generate">
//     <div data-mode-switch-target="write">...</div>
//     <div data-mode-switch-target="generate">...</div>
//   </div>
export default class extends Controller {
  static targets = ["write", "generate"]

  switch(event) {
    const mode = event.params.target
    this.writeTarget.classList.toggle("hidden", mode !== "write")
    this.generateTarget.classList.toggle("hidden", mode !== "generate")
  }
}
