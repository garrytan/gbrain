import { Controller } from "@hotwired/stimulus"
import Choices from "choices.js"

// Multiselect author chiclet widget with pointer-based drag-to-reorder.
// Enforces min 1, max 10 authors. Sends ordered IDs via hidden inputs.
export default class extends Controller {
  static targets = ["select", "orderedIds"]
  static values = { min: { type: Number, default: 1 }, max: { type: Number, default: 10 } }

  connect() {
    this.choices = new Choices(this.selectTarget, {
      removeItemButton: true,
      placeholderValue: "Search authors...",
      searchPlaceholderValue: "Search authors...",
      noResultsText: "No matching authors",
      noChoicesText: "No more authors available",
      itemSelectText: "",
      shouldSort: false,
      maxItemCount: this.maxValue
    })

    this.selectTarget.addEventListener("addItem", () => this.syncOrder())
    this.selectTarget.addEventListener("removeItem", (e) => this.handleRemove(e))

    this.setupDragReorder()
    this.syncOrder()
  }

  disconnect() {
    if (this.observer) this.observer.disconnect()
    this._cleanupDrag()
    this.choices.destroy()
  }

  handleRemove(e) {
    // Enforce minimum: if we'd go below min, re-add the item
    const currentCount = this.choices.getValue().length
    if (currentCount < this.minValue) {
      this.choices.setChoiceByValue(e.detail.value.toString())
      return
    }
    this.syncOrder()
  }

  setupDragReorder() {
    const inner = this.element.querySelector(".choices__list--multiple")
    if (!inner) return

    this.observer = new MutationObserver(() => this.attachDraggable())
    this.observer.observe(inner, { childList: true })
    this.attachDraggable()
  }

  attachDraggable() {
    const items = this.element.querySelectorAll(".choices__list--multiple .choices__item")
    items.forEach(item => {
      if (item.dataset.dragAttached) return
      item.dataset.dragAttached = "true"
      item.style.cursor = "grab"
      item.addEventListener("pointerdown", (e) => this._pointerDown(e))
    })
  }

  _pointerDown(e) {
    // Don't drag when clicking the remove button
    if (e.target.closest(".choices__button")) return

    const item = e.target.closest(".choices__item")
    if (!item) return

    // Prevent Choices.js from opening the dropdown
    e.preventDefault()
    e.stopPropagation()

    this._dragItem = item
    this._dragStartX = e.clientX
    this._dragStartY = e.clientY
    this._dragging = false

    // Close dropdown if open
    this.choices.hideDropdown()

    this._onPointerMove = (ev) => this._pointerMove(ev)
    this._onPointerUp = (ev) => this._pointerUp(ev)
    document.addEventListener("pointermove", this._onPointerMove)
    document.addEventListener("pointerup", this._onPointerUp)
  }

  _pointerMove(e) {
    if (!this._dragItem) return

    const dx = e.clientX - this._dragStartX
    const dy = e.clientY - this._dragStartY

    // Require 4px movement to start drag (avoids accidental drags on click)
    if (!this._dragging) {
      if (Math.abs(dx) + Math.abs(dy) < 4) return
      this._dragging = true
      this._dragItem.classList.add("dragging")
      this._dragItem.style.cursor = "grabbing"
      this.choices.hideDropdown()
    }

    // Find which sibling we're over and swap
    const container = this._dragItem.parentNode
    const siblings = [...container.querySelectorAll(".choices__item")]
    for (const sib of siblings) {
      if (sib === this._dragItem) continue
      const rect = sib.getBoundingClientRect()
      const midX = rect.left + rect.width / 2
      if (e.clientX < midX && sib.compareDocumentPosition(this._dragItem) & Node.DOCUMENT_POSITION_FOLLOWING) {
        container.insertBefore(this._dragItem, sib)
        break
      }
      if (e.clientX > midX && sib.compareDocumentPosition(this._dragItem) & Node.DOCUMENT_POSITION_PRECEDING) {
        container.insertBefore(this._dragItem, sib.nextSibling)
        break
      }
    }
  }

  _pointerUp(e) {
    this._cleanupDrag()
    if (this._dragging) {
      this.syncOrderFromDom()
    }
    this._dragItem = null
    this._dragging = false
  }

  _cleanupDrag() {
    if (this._dragItem) {
      this._dragItem.classList.remove("dragging")
      this._dragItem.style.cursor = "grab"
    }
    document.removeEventListener("pointermove", this._onPointerMove)
    document.removeEventListener("pointerup", this._onPointerUp)
  }

  syncOrder() {
    const values = this.choices.getValue(true)
    this.updateHiddenInputs(values)
  }

  syncOrderFromDom() {
    const items = this.element.querySelectorAll(".choices__list--multiple .choices__item")
    const values = [...items]
      .map(item => item.dataset.value)
      .filter(v => v && v !== "undefined")
    this.updateHiddenInputs(values)
  }

  updateHiddenInputs(authorIds) {
    const container = this.orderedIdsTarget
    container.innerHTML = ""
    authorIds.forEach(id => {
      const input = document.createElement("input")
      input.type = "hidden"
      input.name = "post[ordered_author_ids][]"
      input.value = id
      input.setAttribute("form", "post-form")
      container.appendChild(input)
    })
  }
}
