import { Controller } from "@hotwired/stimulus"

// Drives the generic email modal form: when an event is selected, the
// "Event invite list" option appears in the audience dropdown with the
// correct count. When no event is selected, the option is hidden and the
// audience resets to members_only if it was on event_invite_list.
export default class extends Controller {
  static targets = ["eventSelect", "audienceSelect", "eventOnlyOption"]

  eventChanged() {
    const opt = this.eventSelectTarget.options[this.eventSelectTarget.selectedIndex]
    const hasEvent = !!opt.value

    if (!this.hasEventOnlyOptionTarget) return

    const eventOpt = this.eventOnlyOptionTarget
    eventOpt.style.display = hasEvent ? "" : "none"
    eventOpt.disabled = !hasEvent

    if (hasEvent) {
      const n = opt.getAttribute("data-invite-list-count") || "0"
      eventOpt.textContent = `Event invite list — ${n} awaiting reply`
    } else if (this.audienceSelectTarget.value === "event_invite_list") {
      this.audienceSelectTarget.value = "members_only"
    }
  }
}
