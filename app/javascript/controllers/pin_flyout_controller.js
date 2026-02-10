import { Controller } from "@hotwired/stimulus"

// Pin flyout controller for selecting pinned position (1-5)
export default class extends Controller {
  static targets = ["flyout", "button"]
  static values = {
    postId: Number,
    pinnedPosition: Number,
    positionsUrl: String,
    pinUrl: String,
    unpinUrl: String
  }

  connect() {
    // Close flyout when clicking outside
    this.boundClickOutside = this.clickOutside.bind(this)
    document.addEventListener("click", this.boundClickOutside)
  }

  disconnect() {
    document.removeEventListener("click", this.boundClickOutside)
  }

  async toggle(event) {
    event.preventDefault()
    event.stopPropagation()

    if (this.flyoutTarget.classList.contains("hidden")) {
      await this.loadPositions()
      this.flyoutTarget.classList.remove("hidden")
      // Force container visible and above other cards while flyout is open
      this.element.style.opacity = "1"
      this.element.style.zIndex = "50"
    } else {
      this.close()
    }
  }

  close() {
    this.flyoutTarget.classList.add("hidden")
    // Revert to CSS group-hover behavior
    this.element.style.opacity = ""
    this.element.style.zIndex = ""
  }

  clickOutside(event) {
    if (!this.element.contains(event.target)) {
      this.close()
    }
  }

  async loadPositions() {
    try {
      const response = await fetch(this.positionsUrlValue, {
        headers: {
          "Accept": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        }
      })
      const data = await response.json()
      this.renderPositions(data)
    } catch (error) {
      console.error("Failed to load positions:", error)
    }
  }

  renderPositions(data) {
    const container = this.flyoutTarget.querySelector("[data-positions-list]")
    if (!container) return

    container.innerHTML = data.positions.map(pos => {
      const isCurrent = pos.is_current
      const hasPost = pos.post !== null
      const otherPostTitle = hasPost && !isCurrent ? pos.post.title : null

      return `
        <button
          type="button"
          data-action="pin-flyout#selectPosition"
          data-position="${pos.position}"
          class="w-full flex items-center justify-between px-3 py-2 text-sm bg-white hover:bg-fog transition-colors ${isCurrent ? 'bg-fog-dark' : ''}"
        >
          <span class="flex items-center gap-2 flex-shrink-0">
            <span class="w-5 h-5 flex-shrink-0 flex items-center justify-center rounded-full border ${isCurrent ? 'bg-bridge border-bridge text-white' : 'bg-white border-hills text-hills'} text-xs font-medium">
              ${pos.position}
            </span>
            <span class="text-earth-dark whitespace-nowrap">${pos.name}</span>
          </span>
          ${isCurrent ? '<span class="text-xs text-bridge font-medium flex-shrink-0 ml-2">Current</span>' : ''}
          ${otherPostTitle ? `<span class="text-xs text-hills truncate ml-2">${otherPostTitle}</span>` : ''}
        </button>
      `
    }).join("")
  }

  async selectPosition(event) {
    event.preventDefault()
    const position = parseInt(event.currentTarget.dataset.position)
    const isCurrent = this.pinnedPositionValue === position

    try {
      const url = isCurrent ? this.unpinUrlValue : this.pinUrlValue
      const body = isCurrent ? {} : { position: position }

      const response = await fetch(url, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: JSON.stringify(body)
      })

      if (response.ok) {
        const data = await response.json()
        // Store flash message and reload to see changes
        if (data.notice) {
          sessionStorage.setItem("flash_notice", data.notice)
        }
        window.location.reload()
      }
    } catch (error) {
      console.error("Failed to update pin:", error)
    }
  }

  updateButtonState(position, positionName) {
    const isPinned = position !== null
    const button = this.buttonTarget

    // Update button appearance
    if (isPinned) {
      button.classList.remove("text-hills", "hover:text-earth-dark")
      button.classList.add("text-bridge")
      button.title = `Pinned: ${positionName}`
    } else {
      button.classList.remove("text-bridge")
      button.classList.add("text-hills", "hover:text-earth-dark")
      button.title = "Pin Post"
    }

    // Update icon fill
    const svg = button.querySelector("svg")
    if (svg) {
      svg.setAttribute("fill", isPinned ? "currentColor" : "none")
    }
  }
}
