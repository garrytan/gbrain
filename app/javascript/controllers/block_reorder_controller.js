// Drag-and-drop reordering for the email block builder.
//
// Targets:
//   list - the <ol> containing the block <li> elements
//
// Values:
//   url - POST endpoint that accepts { block_ids: [...] } and returns turbo
//         streams replacing the block list and preview.
//
// Each <li> must have data-block-id="<uuid>".
import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["list"]
  static values = { url: String }

  connect() {
    this.draggedEl = null
    const list = this.hasListTarget ? this.listTarget : this.element
    list.querySelectorAll("[data-block-id]").forEach((li) => this.bindItem(li))
  }

  bindItem(li) {
    li.setAttribute("draggable", "true")
    li.addEventListener("dragstart", (e) => {
      this.draggedEl = li
      li.classList.add("opacity-50")
      e.dataTransfer.effectAllowed = "move"
    })
    li.addEventListener("dragend", () => {
      li.classList.remove("opacity-50")
      this.draggedEl = null
    })
    li.addEventListener("dragover", (e) => {
      e.preventDefault()
      e.dataTransfer.dropEffect = "move"
    })
    li.addEventListener("drop", (e) => {
      e.preventDefault()
      if (!this.draggedEl || this.draggedEl === li) return
      const list = this.listElement()
      const items = Array.from(list.querySelectorAll("[data-block-id]"))
      const draggedIndex = items.indexOf(this.draggedEl)
      const targetIndex = items.indexOf(li)
      if (draggedIndex < targetIndex) {
        li.after(this.draggedEl)
      } else {
        li.before(this.draggedEl)
      }
      this.persist()
    })
  }

  // Keyboard-driven reorder: ⌘⇧↑ / ⌘⇧↓ on a focused block.
  moveUp(event) {
    const li = event.currentTarget.closest("[data-block-id]")
    if (!li) return
    const prev = li.previousElementSibling
    if (prev) {
      li.parentNode.insertBefore(li, prev)
      this.persist()
    }
  }

  moveDown(event) {
    const li = event.currentTarget.closest("[data-block-id]")
    if (!li) return
    const next = li.nextElementSibling
    if (next) {
      li.parentNode.insertBefore(next, li)
      this.persist()
    }
  }

  listElement() {
    return this.hasListTarget ? this.listTarget : this.element
  }

  persist() {
    const list = this.listElement()
    const ids = Array.from(list.querySelectorAll("[data-block-id]")).map((el) => el.dataset.blockId)
    const body = new FormData()
    ids.forEach((id) => body.append("block_ids[]", id))
    const csrf = document.querySelector('meta[name="csrf-token"]')?.content
    fetch(this.urlValue, {
      method: "POST",
      headers: {
        Accept: "text/vnd.turbo-stream.html",
        "X-CSRF-Token": csrf || ""
      },
      body
    }).then((res) => res.text()).then((html) => {
      if (window.Turbo) {
        window.Turbo.renderStreamMessage(html)
      }
    })
  }
}
