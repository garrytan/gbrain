import { Controller } from "@hotwired/stimulus"

// Submits the enclosing form via requestSubmit() (Turbo-compatible) when a
// form field fires blur or change. CSP-safe replacement for inline
// onblur="this.form.requestSubmit()" handlers in the email block builder.
//
// Usage:
//   <input data-controller="form-auto-submit"
//          data-action="blur->form-auto-submit#submit">
//   <select data-controller="form-auto-submit"
//           data-action="change->form-auto-submit#submit">
export default class extends Controller {
  submit() {
    this.element.form?.requestSubmit()
  }
}
