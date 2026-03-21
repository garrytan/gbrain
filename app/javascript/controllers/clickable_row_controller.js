import { Controller } from "@hotwired/stimulus"

// Makes table rows or card divs clickable, navigating to a URL.
// Usage: <tr data-controller="clickable-row" data-clickable-row-url-value="/admin/users/1" style="cursor: pointer;">
export default class extends Controller {
  static values = { url: String }

  connect() {
    this.element.style.cursor = "pointer"
  }

  click(event) {
    // Don't navigate if user clicked an existing link or button inside the row
    if (event.target.closest("a, button")) return
    window.location = this.urlValue
  }
}
