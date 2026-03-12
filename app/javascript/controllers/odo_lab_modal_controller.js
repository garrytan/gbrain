import { Controller } from "@hotwired/stimulus"

// Modal management controller for Voice Lab.
// Handles sample/eval modal open/close, prefill, and clone & tweak.
export default class extends Controller {
  static targets = ["sampleModal", "evalModal", "channelSelect", "targetUserRow"]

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
}
