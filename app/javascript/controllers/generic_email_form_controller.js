import { Controller } from "@hotwired/stimulus"

// Drives the "New Generic Email Run" modal. Two jobs:
//   1. React to event selection — show/hide the RSVP chip and swap counts.
//   2. Manage the sentence-form audience chip state — user clicks chips,
//      we compute the `audience_choice` hidden input + live recipient count.
//
// State model:
//   - includeMember (bool), includeNonMember (bool)   — cohort chip
//   - rsvp: "all" | "not_rsvped" | "rsvped"           — RSVP chip (event-only)
//   - excludePress (bool)                              — press chip
//
// The 5 resolver audience_choice values map like so:
//   include=M+NM, rsvp=all       -> "all"
//   include=M,    rsvp=all       -> "members_only"
//   include=NM,   rsvp=all       -> "non_members_only"
//   include=*,    rsvp=not_rsvped-> "not_rsvped"        (member subset not supported yet)
//   include=*,    rsvp=rsvped    -> "actblue_contributors"  (includes shadow users)
export default class extends Controller {
  static targets = [
    "eventSelect",
    "emailTypeSelect", "audienceSection",
    "eventTypedDescription", "eventTypedDescriptionText",
    "audienceSentence",
    "cohortChipWrap", "cohortChip", "cohortLabel", "cohortPopover",
    "memberToggle", "nonMemberToggle",
    "rsvpClauseWrap", "rsvpChip", "rsvpLabel", "rsvpPopover",
    "pressChip", "pressLabel",
    "audienceChoice", "countDisplay", "countPluralS", "countHint",
    "excludePressInput", "includeMemberInput", "includeNonMemberInput"
  ]

  connect() {
    // Default RSVP = not_rsvped. When no event is attached, the chip is
    // hidden and the computed audience_choice ignores the rsvp state.
    this.state = {
      includeMember: true,
      includeNonMember: true,
      rsvp: "not_rsvped",
      excludePress: true
    }
    // eventChanged also handles disabling event-typed email_type options
    // when no event is selected (initial render).
    this.eventChanged()
    document.addEventListener("click", this.handleOutsideClick)
  }

  disconnect() {
    document.removeEventListener("click", this.handleOutsideClick)
  }

  // ── Event select → show RSVP chip on ActBlue events ──────────────────────

  eventChanged() {
    // Event-typed email types require an event. When the admin clears the
    // event select, snap back to initial_invite so the form stays valid.
    if (this.hasEmailTypeSelectTarget) {
      const opt = this.eventSelectTarget.options[this.eventSelectTarget.selectedIndex]
      const hasEvent = !!opt.value
      const currentOpt = this.emailTypeSelectTarget.options[this.emailTypeSelectTarget.selectedIndex]
      if (!hasEvent && currentOpt?.dataset.eventTyped === "true") {
        this.emailTypeSelectTarget.value = "initial_invite"
      }
      // Disable event-typed options when no event is attached.
      Array.from(this.emailTypeSelectTarget.options).forEach((o) => {
        if (o.dataset.eventTyped === "true") o.disabled = !hasEvent
      })
    }
    this.refresh()
  }

  // ── Email type → show/hide audience builder ───────────────────────────────

  emailTypeChanged() {
    this.refresh()
  }

  // True when the currently selected email type is event-typed (recipient
  // selection driven by the type, not by the chip builder).
  isEventTyped() {
    if (!this.hasEmailTypeSelectTarget) return false
    const opt = this.emailTypeSelectTarget.options[this.emailTypeSelectTarget.selectedIndex]
    return opt?.dataset.eventTyped === "true"
  }

  // ── Cohort chip ──────────────────────────────────────────────────────────

  toggleCohortPopover(e) {
    e.stopPropagation()
    this.closeAllPopovers(this.cohortPopoverTarget)
    this.cohortPopoverTarget.style.display =
      this.cohortPopoverTarget.style.display === "block" ? "none" : "block"
  }

  cohortChanged() {
    this.state.includeMember = this.memberToggleTarget.checked
    this.state.includeNonMember = this.nonMemberToggleTarget.checked
    this.refresh()
  }

  // ── RSVP chip ────────────────────────────────────────────────────────────

  toggleRsvpPopover(e) {
    e.stopPropagation()
    this.closeAllPopovers(this.rsvpPopoverTarget)
    this.rsvpPopoverTarget.style.display =
      this.rsvpPopoverTarget.style.display === "block" ? "none" : "block"
  }

  rsvpChanged(e) {
    this.state.rsvp = e.target.value
    this.refresh()
  }

  // ── Press chip (toggle, no popover) ──────────────────────────────────────

  togglePress(e) {
    e.stopPropagation()
    this.state.excludePress = !this.state.excludePress
    this.refresh()
  }

  // ── Render ───────────────────────────────────────────────────────────────

  refresh() {
    const eventOpt = this.eventSelectTarget.options[this.eventSelectTarget.selectedIndex]
    const hasEvent = !!eventOpt.value
    const ticketingMode = eventOpt.getAttribute("data-ticketing-mode") || ""
    const isActblueEvent = hasEvent && ticketingMode === "actblue"

    // Event-typed runs (save_the_date / you_should_meet / waitlist_invite)
    // bypass the audience chip builder — the email_type drives recipient
    // selection. Hide the chip block and surface a static description so
    // admins know who's getting the email.
    const eventTyped = this.isEventTyped()
    if (this.hasAudienceSectionTarget) {
      this.audienceSectionTarget.style.display = eventTyped ? "none" : "block"
    }
    if (this.hasEventTypedDescriptionTarget) {
      if (eventTyped) {
        const opt = this.emailTypeSelectTarget.options[this.emailTypeSelectTarget.selectedIndex]
        this.eventTypedDescriptionTextTarget.textContent =
          opt?.dataset.audienceDescription || "Recipient selection is driven by the email type."
        this.eventTypedDescriptionTarget.style.display = "block"
      } else {
        this.eventTypedDescriptionTarget.style.display = "none"
      }
    }
    if (eventTyped) {
      // Skip chip computation — server will resolve recipients from email_type.
      // Default the hidden audience_choice to a sentinel the server ignores
      // for event-typed runs (the controller checks email_type first).
      if (this.hasAudienceChoiceTarget) this.audienceChoiceTarget.value = "all"
      this.syncHiddenInputs()
      return
    }

    // RSVP chip is only relevant for ActBlue events. On non-ActBlue / no-event
    // runs we fold the whole "who X" clause away — the state persists so
    // reopening the event flips the chip back to the user's last choice.
    if (this.hasRsvpClauseWrapTarget) {
      this.rsvpClauseWrapTarget.style.display = isActblueEvent ? "inline-flex" : "none"
    }
    // Keep the radio in sync with state in case we restored it.
    if (this.hasRsvpPopoverTarget) {
      this.rsvpPopoverTarget.querySelectorAll("input[type=radio]").forEach((r) => {
        r.checked = r.value === this.state.rsvp
      })
    }

    // When RSVP is "rsvped" (email everyone who RSVPed), the cohort chip is
    // informational — the RSVPed set has its own membership and includes
    // shadow users. Fade it out. Only applies when an ActBlue event is
    // actually attached — without it, the "rsvped" state wouldn't even be
    // reachable via the UI, but guarding here prevents the chip getting
    // stuck if state was left over from a previous event selection.
    const cohortLocked = isActblueEvent && this.state.rsvp === "rsvped"
    if (cohortLocked) {
      this.cohortChipWrapTarget.style.opacity = "0.4"
      this.cohortChipTarget.setAttribute("disabled", "true")
      this.cohortChipTarget.style.cursor = "not-allowed"
    } else {
      this.cohortChipWrapTarget.style.opacity = "1"
      this.cohortChipTarget.removeAttribute("disabled")
      this.cohortChipTarget.style.cursor = "pointer"
    }

    // Cohort chip label
    if (this.state.includeMember && this.state.includeNonMember) {
      this.cohortLabelTarget.textContent = "Members and Non-Members"
    } else if (this.state.includeMember) {
      this.cohortLabelTarget.textContent = "Members"
    } else if (this.state.includeNonMember) {
      this.cohortLabelTarget.textContent = "Non-Members"
    } else {
      this.cohortLabelTarget.textContent = "Nobody"
    }

    // RSVP chip label (only meaningful on ActBlue events)
    const rsvpLabels = {
      all: "have any RSVP status",
      not_rsvped: "haven't RSVPed",
      rsvped: "have RSVPed"
    }
    this.rsvpLabelTarget.textContent = rsvpLabels[this.state.rsvp]

    // Press chip toggle: active (orange) = excluded, default = included
    this.pressLabelTarget.textContent = this.state.excludePress ? "are not press" : "press is OK"
    if (this.state.excludePress) {
      this.pressChipTarget.style.background = "white"
      this.pressChipTarget.style.borderColor = "var(--color-fog-dark)"
    } else {
      this.pressChipTarget.style.background = "var(--color-fog)"
      this.pressChipTarget.style.borderColor = "var(--color-hills)"
    }

    // Compute audience_choice + count
    const { choice, count, hint } = this.computeChoiceAndCount(eventOpt, isActblueEvent)
    this.audienceChoiceTarget.value = choice
    this.countDisplayTarget.textContent = count.toLocaleString()
    this.countPluralSTarget.textContent = count === 1 ? "" : "s"
    this.countHintTarget.textContent = hint

    // Sync hidden inputs so the form submission carries the chip state. The
    // server uses these to build the audience_filter — chip toggles are not
    // purely cosmetic.
    this.syncHiddenInputs()
  }

  // Flip hidden inputs' `disabled` attribute so disabled form fields don't
  // submit. `exclude_press` is always submitted (value 1 when excluding,
  // "0" when press-is-OK so ActiveModel::Type::Boolean parses it correctly).
  syncHiddenInputs() {
    if (this.hasExcludePressInputTarget) {
      this.excludePressInputTarget.value = this.state.excludePress ? "1" : "0"
    }
    if (this.hasIncludeMemberInputTarget) {
      this.includeMemberInputTarget.disabled = !this.state.includeMember
    }
    if (this.hasIncludeNonMemberInputTarget) {
      this.includeNonMemberInputTarget.disabled = !this.state.includeNonMember
    }
  }

  computeChoiceAndCount(eventOpt, isActblueEvent) {
    const countAll = parseInt(eventOpt.getAttribute("data-count-all") || "0", 10)
    const countMembers = parseInt(eventOpt.getAttribute("data-count-members") || "0", 10)
    const countNonMembers = parseInt(eventOpt.getAttribute("data-count-non-members") || "0", 10)
    const contribCount = parseInt(eventOpt.getAttribute("data-actblue-contributor-count") || "0", 10)
    const notRsvpedCount = parseInt(eventOpt.getAttribute("data-not-rsvped-count") || "0", 10)

    // RSVPed cohort override — cohort chip is informational here.
    if (isActblueEvent && this.state.rsvp === "rsvped") {
      const note = contribCount > 0
        ? `Includes guests added via ActBlue who aren't in Members or Non-Members.`
        : ""
      return { choice: "actblue_contributors", count: contribCount, hint: note }
    }

    // Not-yet-RSVPed (ActBlue event only). Backend only supports Members +
    // Non-Members for this today; force cohort to both and note it.
    if (isActblueEvent && this.state.rsvp === "not_rsvped") {
      const note = (this.state.includeMember && this.state.includeNonMember)
        ? ""
        : "Not-yet-RSVPed filter currently returns both Members & Non-Members."
      return { choice: "not_rsvped", count: notRsvpedCount, hint: note }
    }

    // rsvp === "all" — plain member/non-member cohort selection.
    if (this.state.includeMember && this.state.includeNonMember) {
      return { choice: "all", count: countAll, hint: "" }
    }
    if (this.state.includeMember) {
      return { choice: "members_only", count: countMembers, hint: "" }
    }
    if (this.state.includeNonMember) {
      return { choice: "non_members_only", count: countNonMembers, hint: "" }
    }
    // Neither checked — no recipients.
    return { choice: "members_only", count: 0, hint: "Pick at least one cohort." }
  }

  // ── Popover management ───────────────────────────────────────────────────

  closeAllPopovers(except) {
    [this.cohortPopoverTarget, this.rsvpPopoverTarget].forEach((el) => {
      if (el && el !== except) el.style.display = "none"
    })
  }

  handleOutsideClick = (e) => {
    // Close popovers when clicking outside the sentence. Checks against the
    // controller's root element so click-inside-popover doesn't close it.
    if (!this.audienceSentenceTarget.contains(e.target)) {
      this.closeAllPopovers(null)
    }
  }
}
