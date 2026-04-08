import { Controller } from "@hotwired/stimulus"

// Prevents click events from bubbling up to parent elements.
// Use on elements inside <summary> to prevent toggling <details>.
//
// Usage: <div data-controller="stop-propagation" data-action="click->stop-propagation#stop">
export default class extends Controller {
  stop(event) {
    event.stopPropagation()
  }
}
