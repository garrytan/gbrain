import { Controller } from "@hotwired/stimulus"

// Modal management controller for Voice Lab.
// Handles sample/eval modal open/close, prefill, and clone & tweak.
export default class extends Controller {
  static targets = ["sampleModal", "evalModal", "channelSelect", "contextSelect", "targetUserRow"]

  // Keyword map: concept text patterns → article type context slugs
  static CONTEXT_KEYWORDS = {
    expose_accountability: [/\$\d/, /fraud/i, /money/i, /grift/i, /corruption/i, /audit/i, /waste/i, /accountability/i, /investigation/i, /taxpayer/i, /nonprofit/i, /contract/i],
    data_demolition: [/\d+%/, /data/i, /percent/i, /jumped/i, /numbers/i, /statistic/i, /budget/i, /analysis/i, /billion/i, /million/i],
    character_study: [/voting record/i, /persona/i, /character/i, /contrast/i, /who is/i, /profile.*record/i],
    tech_vision: [/framework/i, /ai\b/i, /technology/i, /startup/i, /launch/i, /platform/i, /open source/i, /model/i, /builder/i],
    community_defense: [/identity/i, /community/i, /belong/i, /personal/i, /experience/i, /manifesto/i, /immigrant/i, /minority/i],
    satire_creative: [/satire/i, /humor/i, /parody/i, /modest proposal/i, /absurd/i, /ironic/i, /redefin/i],
    profile_piece: [/interview/i, /meet\b/i, /journey/i, /story of/i, /who.*is/i, /portrait/i],
    policy_argument: [/bill/i, /legislation/i, /reform/i, /proposition/i, /policy/i, /regulation/i, /zoning/i, /ballot/i]
  }

  openSampleModal() {
    if (this.hasSampleModalTarget) this.sampleModalTarget.showModal()
  }

  closeSampleModal() {
    if (this.hasSampleModalTarget) this.sampleModalTarget.close()
  }

  openEvalModal() {
    if (this.hasEvalModalTarget) this.evalModalTarget.showModal()
  }

  closeEvalModal() {
    if (this.hasEvalModalTarget) this.evalModalTarget.close()
  }

  cloneRun(event) {
    event.preventDefault()
    event.stopPropagation()
    const item = event.currentTarget.closest("[data-run-type]")
    if (!item) return

    const runType = item.dataset.runType
    if (runType === "sample") {
      this.prefillSampleModal(item.dataset)
      this.openSampleModal()
    } else {
      this.prefillEvalModal(item.dataset)
      this.openEvalModal()
    }
  }

  prefillSampleModal(data) {
    if (!this.hasSampleModalTarget) return
    const modal = this.sampleModalTarget
    const setVal = (name, val) => {
      const el = modal.querySelector(`[name="${name}"]`)
      if (el && val) el.value = val
    }
    setVal("channel", data.channel)
    setVal("voice_id", data.voiceId)
    setVal("context_id", data.contextId)
    setVal("concept", data.concept)
    if (data.modelTier) {
      const radio = modal.querySelector(`input[name="model_tier"][value="${data.modelTier}"]`)
      if (radio) radio.checked = true
    }
    this.toggleTargetUser()
  }

  prefillEvalModal(data) {
    if (!this.hasEvalModalTarget) return
    const modal = this.evalModalTarget
    const setVal = (name, val) => {
      const el = modal.querySelector(`[name="${name}"]`)
      if (el && val) el.value = val
    }
    setVal("voice_id", data.voiceId)
    setVal("eval_suite", data.evalSuite)
    if (data.evalTier) {
      const radio = modal.querySelector(`input[name="eval_tier"][value="${data.evalTier}"]`)
      if (radio) radio.checked = true
    }
  }

  channelChanged() {
    this.toggleTargetUser()
  }

  toggleTargetUser() {
    if (!this.hasTargetUserRowTarget || !this.hasChannelSelectTarget) return
    const isEmail = ["digest", "reply", "welcome"].includes(this.channelSelectTarget.value)
    this.targetUserRowTarget.style.display = isEmail ? "block" : "none"
  }

  // Auto-suggest a context based on concept text keywords.
  // Only suggests if no context is currently selected (user hasn't manually chosen one).
  suggestContext() {
    if (!this.hasContextSelectTarget) return
    const select = this.contextSelectTarget
    // Don't override a manual selection
    if (select.value !== "") return

    const concept = this.element.querySelector('[name="concept"]')?.value || ""
    if (concept.length < 5) return

    for (const [slug, patterns] of Object.entries(this.constructor.CONTEXT_KEYWORDS)) {
      if (patterns.some(re => re.test(concept))) {
        // Find the option by data-slug attribute (avoids accented/formatted name mismatches)
        const option = Array.from(select.options).find(o => o.dataset.slug === slug)
        if (option) {
          select.value = option.value
          // Visual hint that this was auto-suggested
          select.style.borderColor = "var(--sky)"
          setTimeout(() => { select.style.borderColor = "" }, 2000)
          return
        }
      }
    }
  }
}
