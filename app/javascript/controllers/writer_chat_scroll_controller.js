import { Controller } from "@hotwired/stimulus"

// Writer Chat messages region: pin to the newest message UNLESS the user has
// scrolled up to read earlier messages. Scroll-hijack prevention: once the
// user scrolls away from the bottom, don't force them back down when new
// messages arrive. A small threshold (32px) absorbs line-height rounding.
const NEAR_BOTTOM_PX = 32
export default class extends Controller {
  connect() {
    this.pinnedToBottom = true
    this.scrollToBottom()
    this.element.addEventListener("scroll", this.onScroll)
    this.observer = new MutationObserver(() => {
      if (this.pinnedToBottom) this.scrollToBottom()
    })
    this.observer.observe(this.element, { childList: true, subtree: true })
  }

  disconnect() {
    this.element.removeEventListener("scroll", this.onScroll)
    this.observer?.disconnect()
  }

  onScroll = () => {
    const distanceFromBottom =
      this.element.scrollHeight - this.element.scrollTop - this.element.clientHeight
    this.pinnedToBottom = distanceFromBottom <= NEAR_BOTTOM_PX
  }

  scrollToBottom() {
    this.element.scrollTop = this.element.scrollHeight
  }
}
