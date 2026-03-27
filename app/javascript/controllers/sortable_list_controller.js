import { Controller } from "@hotwired/stimulus"

// Generic drag-to-reorder controller for admin lists.
// Usage:
//   <tbody data-controller="sortable-list" data-sortable-list-url-value="/admin/action_groups/reorder">
//     <tr data-sortable-list-target="item" data-id="123">...</tr>
//   </tbody>
export default class extends Controller {
  static targets = ["item"]
  static values = { url: String }

  connect() {
    this.dragging = null
    this.placeholder = null
    this.startY = 0
    this.offsetY = 0
    this.boundMove = null
    this.boundUp = null
  }

  disconnect() {
    if (this.boundMove) document.removeEventListener("pointermove", this.boundMove)
    if (this.boundUp) document.removeEventListener("pointerup", this.boundUp)
  }

  itemTargetConnected(el) {
    const handle = el.querySelector("[data-drag-handle]") || el
    handle.style.cursor = "grab"
    handle.addEventListener("pointerdown", (e) => this.onPointerDown(e, el))
  }

  onPointerDown(e, el) {
    if (e.button !== 0) return
    if (e.target.closest("a, button, input, select")) return

    e.preventDefault()
    this.dragging = el
    this.startY = e.clientY

    const rect = el.getBoundingClientRect()
    this.offsetY = e.clientY - rect.top

    // Create placeholder
    this.placeholder = document.createElement("tr")
    this.placeholder.style.height = `${rect.height}px`
    this.placeholder.innerHTML = `<td colspan="99" style="background: rgba(176,74,50,0.08); border: 2px dashed rgba(176,74,50,0.3);"></td>`
    el.parentNode.insertBefore(this.placeholder, el)

    // Float the dragged row
    el.style.position = "fixed"
    el.style.top = `${rect.top}px`
    el.style.left = `${rect.left}px`
    el.style.width = `${rect.width}px`
    el.style.zIndex = "9999"
    el.style.opacity = "0.9"
    el.style.boxShadow = "0 4px 16px rgba(0,0,0,0.15)"
    el.style.background = "white"
    el.style.pointerEvents = "none"

    this.boundMove = (e) => this.onPointerMove(e)
    this.boundUp = (e) => this.onPointerUp(e)
    document.addEventListener("pointermove", this.boundMove)
    document.addEventListener("pointerup", this.boundUp)
  }

  onPointerMove(e) {
    if (!this.dragging) return

    const top = e.clientY - this.offsetY
    this.dragging.style.top = `${top}px`

    // Find which sibling we're hovering over
    const items = this.itemTargets.filter((i) => i !== this.dragging)
    for (const item of items) {
      const rect = item.getBoundingClientRect()
      const midY = rect.top + rect.height / 2
      if (e.clientY < midY) {
        item.parentNode.insertBefore(this.placeholder, item)
        return
      }
    }
    // Past all items, put at end
    if (items.length > 0) {
      const last = items[items.length - 1]
      last.parentNode.insertBefore(this.placeholder, last.nextSibling)
    }
  }

  onPointerUp(_e) {
    if (!this.dragging) return

    document.removeEventListener("pointermove", this.boundMove)
    document.removeEventListener("pointerup", this.boundUp)

    // Put dragged row back into DOM at placeholder position
    this.placeholder.parentNode.insertBefore(this.dragging, this.placeholder)
    this.placeholder.remove()

    // Reset styles
    this.dragging.style.position = ""
    this.dragging.style.top = ""
    this.dragging.style.left = ""
    this.dragging.style.width = ""
    this.dragging.style.zIndex = ""
    this.dragging.style.opacity = ""
    this.dragging.style.boxShadow = ""
    this.dragging.style.background = ""
    this.dragging.style.pointerEvents = ""

    this.dragging = null
    this.saveOrder()
  }

  saveOrder() {
    const ids = this.itemTargets.map((el) => el.dataset.id)
    const token = document.querySelector('meta[name="csrf-token"]')?.content

    fetch(this.urlValue, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": token,
      },
      body: JSON.stringify({ ids }),
    })
      .then((res) => {
        if (!res.ok) console.error("sortable-list: reorder failed", res.status)
      })
      .catch((err) => {
        console.error("sortable-list: reorder error", err)
      })
  }
}
