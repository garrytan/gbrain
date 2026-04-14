import { Controller } from "@hotwired/stimulus"

// Submits the enclosing form as soon as an input value changes.
// Used by file-upload inputs that should kick off immediately on selection
// without requiring a separate submit click.
//
// Usage:
//   <form>
//     <input type="file" data-controller="auto-submit" data-action="change->auto-submit#submit">
//   </form>
//
// CSP-safe replacement for `onchange="this.form.submit()"` — inline event
// handlers are blocked by our CSP headers.
export default class extends Controller {
  submit() {
    this.element.form?.submit()
  }
}
