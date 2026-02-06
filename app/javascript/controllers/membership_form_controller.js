import { Controller } from "@hotwired/stimulus"

const STORAGE_KEY = "garryslist_membership_draft"

export default class extends Controller {
  static targets = [
    "step", "progress", "prevButton", "nextButton", "submitButton",
    "charCount", "whyJoin", "locationInput", "continueFlash",
    "reviewLocation", "reviewCivicIssues", "reviewCivicEngagement", "reviewWhyJoin", "reviewReferral"
  ]
  static values = { current: { type: Number, default: 0 }, total: Number }

  connect() {
    this.totalValue = this.stepTargets.length
    this.stepApprovals = {}
    this.debounceTimer = null
    this.saveDraftTimer = null
    this.evaluating = false
    this.restoreState()
    this.initAutocomplete()
  }

  // ── Server + localStorage state management ──

  restoreState() {
    // Server state takes precedence (set via data attributes)
    const serverStep = this.element.dataset.serverStep
    if (serverStep !== undefined && serverStep !== "") {
      this.showStep(parseInt(serverStep, 10))
      // Clear stale localStorage if server has data
      this.clearStorage()
    } else {
      // Fall back to localStorage
      this.restoreFromStorage()
    }
  }

  saveDraftToServer() {
    clearTimeout(this.saveDraftTimer)
    this.saveDraftTimer = setTimeout(() => this.performServerSave(), 1000)
  }

  async performServerSave() {
    const formData = this.gatherFormData()
    formData.append("current_step", this.currentValue)

    try {
      const token = document.querySelector("meta[name='csrf-token']")?.content
      await fetch("/membership", {
        method: "PATCH",
        headers: { "X-CSRF-Token": token },
        body: formData
      })
    } catch {
      // Server save failed, localStorage backup already saved
    }
  }

  gatherFormData() {
    const formData = new FormData()

    const location = this.element.querySelector("[name='membership[location]']")?.value
    if (location) formData.append("membership[location]", location)

    const civicIssues = this.element.querySelector("[name='membership[civic_issues]']")?.value
    if (civicIssues) formData.append("membership[civic_issues]", civicIssues)

    this.element.querySelectorAll("[name='membership[civic_issues_list][]']:checked").forEach(cb => {
      formData.append("membership[civic_issues_list][]", cb.value)
    })

    const civicEngagement = this.element.querySelector("[name='membership[civic_engagement]']")?.value
    if (civicEngagement) formData.append("membership[civic_engagement]", civicEngagement)

    this.element.querySelectorAll("[name='membership[civic_engagement_list][]']:checked").forEach(cb => {
      formData.append("membership[civic_engagement_list][]", cb.value)
    })

    if (this.hasWhyJoinTarget && this.whyJoinTarget.value) {
      formData.append("membership[why_join]", this.whyJoinTarget.value)
    }

    const referral = this.element.querySelector("[name='membership[referral_source]']")?.value
    if (referral) formData.append("membership[referral_source]", referral)

    return formData
  }

  // ── LocalStorage persistence ──

  saveToStorage() {
    const data = {
      step: this.currentValue,
      location: this.element.querySelector("[name='membership[location]']")?.value || "",
      civic_issues_text: this.element.querySelector("[name='membership[civic_issues]']")?.value || "",
      civic_issues_checks: Array.from(this.element.querySelectorAll("[name='membership[civic_issues_list][]']:checked")).map(c => c.value),
      civic_engagement_text: this.element.querySelector("[name='membership[civic_engagement]']")?.value || "",
      civic_engagement_checks: Array.from(this.element.querySelectorAll("[name='membership[civic_engagement_list][]']:checked")).map(c => c.value),
      why_join: this.hasWhyJoinTarget ? this.whyJoinTarget.value : "",
      referral_source: this.element.querySelector("[name='membership[referral_source]']")?.value || "",
      saved_at: Date.now()
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)) } catch {}

    // Also save to server (debounced)
    this.saveDraftToServer()
  }

  restoreFromStorage() {
    let data
    try { data = JSON.parse(localStorage.getItem(STORAGE_KEY)) } catch {}

    if (!data) {
      this.showStep(0)
      return
    }

    // Expire after 7 days
    if (Date.now() - data.saved_at > 7 * 24 * 60 * 60 * 1000) {
      localStorage.removeItem(STORAGE_KEY)
      this.showStep(0)
      return
    }

    // Restore text fields
    const locationField = this.element.querySelector("[name='membership[location]']")
    if (locationField && data.location) locationField.value = data.location

    const civicIssuesField = this.element.querySelector("[name='membership[civic_issues]']")
    if (civicIssuesField && data.civic_issues_text) civicIssuesField.value = data.civic_issues_text

    const civicEngagementField = this.element.querySelector("[name='membership[civic_engagement]']")
    if (civicEngagementField && data.civic_engagement_text) civicEngagementField.value = data.civic_engagement_text

    if (this.hasWhyJoinTarget && data.why_join) this.whyJoinTarget.value = data.why_join

    const referralField = this.element.querySelector("[name='membership[referral_source]']")
    if (referralField && data.referral_source) referralField.value = data.referral_source

    // Restore checkboxes
    if (data.civic_issues_checks?.length) {
      this.element.querySelectorAll("[name='membership[civic_issues_list][]']").forEach(cb => {
        cb.checked = data.civic_issues_checks.includes(cb.value)
      })
    }
    if (data.civic_engagement_checks?.length) {
      this.element.querySelectorAll("[name='membership[civic_engagement_list][]']").forEach(cb => {
        cb.checked = data.civic_engagement_checks.includes(cb.value)
      })
    }

    // Update char count if why_join was restored
    this.updateCharCount()

    // Restore step position
    this.showStep(data.step || 0)
  }

  clearStorage() {
    try { localStorage.removeItem(STORAGE_KEY) } catch {}
  }

  // ── Google Places Autocomplete ──

  initAutocomplete() {
    if (!this.hasLocationInputTarget) return

    if (window.google?.maps?.places) {
      this.setupAutocomplete()
    } else {
      window.initPlacesAutocomplete = () => this.setupAutocomplete()
    }
  }

  setupAutocomplete() {
    if (!this.hasLocationInputTarget || this.autocomplete) return

    const bayArea = new google.maps.LatLngBounds(
      new google.maps.LatLng(36.8, -122.6),
      new google.maps.LatLng(38.0, -121.5)
    )

    this.autocomplete = new google.maps.places.Autocomplete(this.locationInputTarget, {
      bounds: bayArea,
      types: ["geocode"],
      componentRestrictions: { country: "us" },
      fields: ["formatted_address"]
    })

    this.autocomplete.addListener("place_changed", () => {
      const place = this.autocomplete.getPlace()
      if (place.formatted_address) {
        this.locationInputTarget.value = place.formatted_address
        this.saveToStorage()
      }
    })
  }

  // ── Inline Haiku evaluation ──

  onEvaluatableInput() {
    const stepIndex = this.currentValue
    this.stepApprovals[stepIndex] = false
    this.updateContinueState()
    this.hideContinueFlash()
    this.saveToStorage()

    clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => this.evaluateCurrentStep(), 2000)
  }

  async evaluateCurrentStep() {
    const stepIndex = this.currentValue
    const stepEl = this.stepTargets[stepIndex]
    const stepName = stepEl?.dataset.evaluatableStep
    if (!stepName) return

    const textarea = stepEl.querySelector("textarea")
    const content = textarea?.value?.trim()
    if (!content || content.length < 15) return

    const checkboxes = stepEl.querySelectorAll("input[type='checkbox']:checked")
    const selections = Array.from(checkboxes).map(c => c.value).join(", ")

    this.evaluating = true
    const feedbackEl = stepEl.querySelector(".step-feedback")

    try {
      const token = document.querySelector("meta[name='csrf-token']")?.content
      const response = await fetch("/membership/evaluate_step", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": token
        },
        body: JSON.stringify({ step: stepName, content, selections })
      })

      if (!response.ok) {
        this.stepApprovals[stepIndex] = true
        this.updateContinueState()
        return
      }

      const result = await response.json()
      this.stepApprovals[stepIndex] = result.pass

      if (feedbackEl) {
        if (!result.pass && result.question) {
          feedbackEl.textContent = result.question
          feedbackEl.classList.remove("hidden")
        } else {
          feedbackEl.classList.add("hidden")
        }
      }

      this.updateContinueState()
    } catch {
      this.stepApprovals[stepIndex] = true
      this.updateContinueState()
    } finally {
      this.evaluating = false
    }
  }

  isEvaluatableStep(index) {
    return this.stepTargets[index]?.dataset.evaluatableStep != null
  }

  updateContinueState() {
    if (!this.hasNextButtonTarget) return
    const stepIndex = this.currentValue

    if (this.isEvaluatableStep(stepIndex) && !this.stepApprovals[stepIndex]) {
      this.nextButtonTarget.classList.add("opacity-50")
    } else {
      this.nextButtonTarget.classList.remove("opacity-50")
    }
  }

  showContinueFlash() {
    if (!this.hasContinueFlashTarget) return
    this.continueFlashTarget.classList.remove("hidden")
    clearTimeout(this.flashTimer)
    this.flashTimer = setTimeout(() => {
      this.continueFlashTarget.classList.add("hidden")
    }, 3000)
  }

  hideContinueFlash() {
    if (!this.hasContinueFlashTarget) return
    this.continueFlashTarget.classList.add("hidden")
    clearTimeout(this.flashTimer)
  }

  // ── Navigation ──

  next() {
    const stepIndex = this.currentValue

    if (this.isEvaluatableStep(stepIndex)) {
      const textarea = this.stepTargets[stepIndex]?.querySelector("textarea")
      const hasText = textarea && textarea.value.trim().length > 0

      if (hasText && !this.stepApprovals[stepIndex]) {
        this.showContinueFlash()
        if (!this.evaluating) {
          clearTimeout(this.debounceTimer)
          this.evaluateCurrentStep()
        }
        return
      }
    }

    if (this.validateCurrentStep()) {
      const nextStep = this.currentValue + 1
      if (nextStep === this.totalValue - 1) {
        this.populateReview()
      }
      this.saveToStorage()
      this.showStep(nextStep)
    }
  }

  prev() {
    this.hideContinueFlash()
    this.saveToStorage()
    this.showStep(this.currentValue - 1)
  }

  goToStep(event) {
    const step = parseInt(event.currentTarget.dataset.step)
    this.hideContinueFlash()
    this.showStep(step)
  }

  showStep(index) {
    this.currentValue = index
    this.stepTargets.forEach((step, i) => {
      step.classList.toggle("hidden", i !== index)
    })
    this.updateProgress()
    this.updateButtons()
    this.updateContinueState()
    this.hideContinueFlash()
  }

  updateProgress() {
    if (this.hasProgressTarget) {
      const pct = ((this.currentValue + 1) / this.totalValue) * 100
      this.progressTarget.style.width = `${pct}%`
    }
  }

  updateButtons() {
    const isFirst = this.currentValue === 0
    const isLast = this.currentValue === this.totalValue - 1

    if (this.hasPrevButtonTarget) {
      this.prevButtonTarget.classList.toggle("hidden", isFirst)
    }
    if (this.hasNextButtonTarget) {
      this.nextButtonTarget.classList.toggle("hidden", isLast)
    }
    if (this.hasSubmitButtonTarget) {
      this.submitButtonTarget.classList.toggle("hidden", !isLast)
    }
  }

  validateCurrentStep() {
    const currentStep = this.stepTargets[this.currentValue]
    const requiredFields = currentStep.querySelectorAll("[required]")
    let valid = true

    requiredFields.forEach(field => {
      if (!field.value.trim()) {
        field.classList.add("border-red-400")
        valid = false
      } else {
        field.classList.remove("border-red-400")
      }
    })

    if (this.hasWhyJoinTarget && currentStep.contains(this.whyJoinTarget)) {
      const len = this.whyJoinTarget.value.trim().length
      if (len < 200) {
        this.whyJoinTarget.classList.add("border-red-400")
        valid = false
      }
    }

    return valid
  }

  updateCharCount() {
    if (this.hasCharCountTarget && this.hasWhyJoinTarget) {
      const len = this.whyJoinTarget.value.length
      this.charCountTarget.textContent = `${len}/200 characters`
      if (len >= 200) {
        this.charCountTarget.classList.remove("text-red-500")
        this.charCountTarget.classList.add("text-bridge")
      } else {
        this.charCountTarget.classList.remove("text-bridge")
        this.charCountTarget.classList.add("text-red-500")
      }
    }
  }

  populateReview() {
    const locationField = this.element.querySelector("[name='membership[location]']")
    if (this.hasReviewLocationTarget && locationField) {
      this.reviewLocationTarget.textContent = locationField.value || "Not provided"
    }

    const issueChecks = this.element.querySelectorAll("[name='membership[civic_issues_list][]']:checked")
    const issueText = this.element.querySelector("[name='membership[civic_issues]']")
    if (this.hasReviewCivicIssuesTarget) {
      const checked = Array.from(issueChecks).map(c => c.value)
      const extra = issueText?.value?.trim()
      const parts = [...checked]
      if (extra) parts.push(extra)
      this.reviewCivicIssuesTarget.textContent = parts.join(", ") || "Not provided"
    }

    const engageChecks = this.element.querySelectorAll("[name='membership[civic_engagement_list][]']:checked")
    const engageText = this.element.querySelector("[name='membership[civic_engagement]']")
    if (this.hasReviewCivicEngagementTarget) {
      const checked = Array.from(engageChecks).map(c => c.value)
      const extra = engageText?.value?.trim()
      const parts = [...checked]
      if (extra) parts.push(extra)
      this.reviewCivicEngagementTarget.textContent = parts.join(", ") || "Not provided"
    }

    if (this.hasReviewWhyJoinTarget && this.hasWhyJoinTarget) {
      this.reviewWhyJoinTarget.textContent = this.whyJoinTarget.value || "Not provided"
    }

    const referralField = this.element.querySelector("[name='membership[referral_source]']")
    if (this.hasReviewReferralTarget && referralField) {
      const selected = referralField.options?.[referralField.selectedIndex]
      this.reviewReferralTarget.textContent = (selected?.text && selected.value) ? selected.text : "Not provided"
    }
  }
}
