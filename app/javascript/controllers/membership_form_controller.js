import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = [
    "step", "progress", "prevButton", "nextButton", "submitButton",
    "charCount", "whyJoin",
    "reviewLocation", "reviewCivicIssues", "reviewCivicEngagement", "reviewWhyJoin", "reviewReferral"
  ]
  static values = { current: { type: Number, default: 0 }, total: Number }

  connect() {
    this.totalValue = this.stepTargets.length
    this.showStep(0)
  }

  next() {
    if (this.validateCurrentStep()) {
      const nextStep = this.currentValue + 1
      // If moving to review step, populate summaries
      if (nextStep === this.totalValue - 1) {
        this.populateReview()
      }
      this.showStep(nextStep)
    }
  }

  prev() {
    this.showStep(this.currentValue - 1)
  }

  goToStep(event) {
    const step = parseInt(event.currentTarget.dataset.step)
    this.showStep(step)
  }

  showStep(index) {
    this.currentValue = index
    this.stepTargets.forEach((step, i) => {
      step.classList.toggle("hidden", i !== index)
    })
    this.updateProgress()
    this.updateButtons()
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

    // Special validation for why_join (200 char minimum)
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
    // Location
    const locationField = this.element.querySelector("[name='membership[location]']")
    if (this.hasReviewLocationTarget && locationField) {
      this.reviewLocationTarget.textContent = locationField.value || "Not provided"
    }

    // Civic Issues (checkboxes + textarea)
    const issueChecks = this.element.querySelectorAll("[name='membership[civic_issues_list][]']:checked")
    const issueText = this.element.querySelector("[name='membership[civic_issues]']")
    if (this.hasReviewCivicIssuesTarget) {
      const checked = Array.from(issueChecks).map(c => c.value)
      const extra = issueText?.value?.trim()
      const parts = [...checked]
      if (extra) parts.push(extra)
      this.reviewCivicIssuesTarget.textContent = parts.join(", ") || "Not provided"
    }

    // Civic Engagement (checkboxes + textarea)
    const engageChecks = this.element.querySelectorAll("[name='membership[civic_engagement_list][]']:checked")
    const engageText = this.element.querySelector("[name='membership[civic_engagement]']")
    if (this.hasReviewCivicEngagementTarget) {
      const checked = Array.from(engageChecks).map(c => c.value)
      const extra = engageText?.value?.trim()
      const parts = [...checked]
      if (extra) parts.push(extra)
      this.reviewCivicEngagementTarget.textContent = parts.join(", ") || "Not provided"
    }

    // Why Join
    if (this.hasReviewWhyJoinTarget && this.hasWhyJoinTarget) {
      this.reviewWhyJoinTarget.textContent = this.whyJoinTarget.value || "Not provided"
    }

    // Referral
    const referralField = this.element.querySelector("[name='membership[referral_source]']")
    if (this.hasReviewReferralTarget && referralField) {
      const selected = referralField.options?.[referralField.selectedIndex]
      this.reviewReferralTarget.textContent = (selected?.text && selected.value) ? selected.text : "Not provided"
    }
  }
}
