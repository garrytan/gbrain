import { Controller } from "@hotwired/stimulus"
import Choices from "choices.js"

// Multiselect chiclet widget for draft reviewers.
// Simpler than author-select: no drag-to-reorder, no min/max enforcement.
export default class extends Controller {
  static targets = ["select", "hiddenInputs"]

  connect() {
    this.choices = new Choices(this.selectTarget, {
      removeItemButton: true,
      placeholderValue: "Search reviewers...",
      searchPlaceholderValue: "Search reviewers...",
      noResultsText: "No matching users",
      noChoicesText: "No more users available",
      itemSelectText: "",
      shouldSort: false
    })

    this.selectTarget.addEventListener("addItem", () => this.syncHiddenInputs())
    this.selectTarget.addEventListener("removeItem", () => this.syncHiddenInputs())
    this.syncHiddenInputs()
  }

  disconnect() {
    if (this.choices) this.choices.destroy()
  }

  syncHiddenInputs() {
    const container = this.hiddenInputsTarget
    container.innerHTML = ""

    // Sentinel ensures the key is always present in the submission, even when
    // all reviewers are removed — otherwise Rails sees no key and leaves the
    // column untouched instead of clearing it.
    const sentinel = document.createElement("input")
    sentinel.type = "hidden"
    sentinel.name = "post[draft_reviewer_ids][]"
    sentinel.value = ""
    sentinel.setAttribute("form", "post-form")
    container.appendChild(sentinel)

    const values = this.choices.getValue(true)
    values.forEach(id => {
      const input = document.createElement("input")
      input.type = "hidden"
      input.name = "post[draft_reviewer_ids][]"
      input.value = id
      input.setAttribute("form", "post-form")
      container.appendChild(input)
    })
  }
}
