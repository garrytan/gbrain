import { Controller } from "@hotwired/stimulus"
import autosize from "autosize"
import { validateName, renderNameWarning, clearNameWarning } from "lib/name_gate"
import { detectCopyPaste, COPY_PASTE_MESSAGE } from "lib/copy_paste_detector"

const STORAGE_KEY = "garryslist_membership_draft"
const ESSAY_MIN_CHARS = 80

const ESSAY_LABELS = {
  grew_up: "Where you're from",
  civic_anger_story: "Anger story",
  most_broken: "Most broken thing",
  influential_leader: "Influential leader"
}
const ESSAY_FIELDS = ["grew_up", "civic_anger_story", "most_broken", "influential_leader"]

const ENCOURAGEMENTS = {
  civic_issues: {
    under: [
      "We know some issues are bigger than others. What are yours? Write at least 80 characters — you're at {n}.",
      "Everyone's got that one issue that keeps them up at night. Tell us yours. At least 80 characters — {n} so far.",
      "What fires you up about your city or state? We want to know. 80 character minimum — you've written {n}.",
      "The issues you pick shape everything we show you. Tell us more. At least 80 characters — {n} so far.",
      "What would you fix first if you could? Write at least 80 characters — you're at {n}."
    ],
    over: [
      "You've hit the minimum. The more you share about your issues, the better we can tailor your weekly emails. {n} characters.",
      "80 characters met. Writing more helps us figure out which races and ballot measures to flag for you. {n} characters.",
      "Minimum reached. The more specific you are, the better we can filter signal from noise on what you care about. {n} characters.",
      "You're past 80. If there's more to say about what matters to you, it helps us personalize your experience. {n} characters.",
      "80 character minimum met. More detail means better matching with the local politics that affect your issues. {n} characters."
    ]
  },
  grew_up: {
    under: [
      "We'd love to know your story. Write at least 80 characters — you're at {n}.",
      "Your hometown shaped you more than you think. Tell us how. At least 80 characters — {n} so far.",
      "What about where you grew up made you the person you are today? 80 character minimum — you've written {n}.",
      "City kid, small town, suburbs — it all matters. Tell us about it. At least 80 characters — {n} so far.",
      "The places we come from stick with us. Where did you come from? Write at least 80 characters — you're at {n}."
    ],
    over: [
      "You've hit the minimum. The more context about where you're from, the better we understand your perspective. {n} characters.",
      "80 characters met. More detail about your background helps us connect you with relevant local stories. {n} characters.",
      "Minimum reached. If there's more to your story, it helps us understand what shaped your point of view. {n} characters.",
      "You're past 80. The more you share about where you come from, the more useful your membership gets. {n} characters.",
      "80 character minimum met. Your background helps us figure out which issues and communities to connect you with. {n} characters."
    ]
  },
  civic_anger_story: {
    under: [
      "If you're here filling this out, you probably care a lot. What set you off? At least 80 characters — {n} so far.",
      "Something in your neighborhood made you angry enough to act. What was it? Write at least 80 characters — you're at {n}.",
      "We all have that moment where we said \"enough.\" What was yours? 80 character minimum — you've written {n}.",
      "Tell us about the thing that made you stop scrolling and start caring. At least 80 characters — {n} so far.",
      "What happened near you that made you want to do something about it? Write at least 80 characters — you're at {n}."
    ],
    over: [
      "You've hit the minimum. More detail about what happened helps us connect you with people working on the same problems. {n} characters.",
      "80 characters met. The more specific the story, the better we understand what kind of change you want to see. {n} characters.",
      "Minimum reached. If there's more to tell, it helps us match you with members who share your frustrations. {n} characters.",
      "You're past 80. Writing more about what set you off helps us surface the right coverage for you. {n} characters.",
      "80 character minimum met. Specific stories help us understand what drives you better than general statements. {n} characters."
    ]
  },
  most_broken: {
    under: [
      "If you could wave a magic wand, what would you change about where you live? Write at least 80 characters — you're at {n}.",
      "What's that one thing in your neighborhood no one seems to be fixing? At least 80 characters — {n} so far.",
      "You walk past it every day and it drives you nuts. What is it? 80 character minimum — you've written {n}.",
      "Every city has something that's obviously broken. What's yours? At least 80 characters — {n} so far.",
      "What problem would you fix tomorrow if someone gave you the power? Write at least 80 characters — you're at {n}."
    ],
    over: [
      "You've hit the minimum. The more specific the problem, the better we can connect you with people working on fixes. {n} characters.",
      "80 characters met. More detail helps us surface the representatives and coverage relevant to what you described. {n} characters.",
      "Minimum reached. If you can be more specific about what's broken, it helps us match you with the right local news. {n} characters.",
      "You're past 80. The more you describe the problem, the easier it is for us to find who's responsible. {n} characters.",
      "80 character minimum met. Real problems described in detail are more useful than vague complaints. {n} characters."
    ]
  },
  influential_leader: {
    under: [
      "We all have heroes we look up to. Who are yours and why? Write at least 80 characters — you're at {n}.",
      "Who changed how you see politics or your community? At least 80 characters — {n} so far.",
      "Name the leader who made you think differently. 80 character minimum — you've written {n}.",
      "Is there someone in public life who made you believe things could be better? At least 80 characters — {n} so far.",
      "Who would you want running your city? Tell us why. Write at least 80 characters — you're at {n}."
    ],
    over: [
      "You've hit the minimum. The \"why\" matters more than the name — more detail helps us understand your values. {n} characters.",
      "80 characters met. Writing more about why they influenced you tells us what kind of leadership you care about. {n} characters.",
      "Minimum reached. If there's more to say about why this person matters to you, it helps us a lot. {n} characters.",
      "You're past 80. The more you explain your pick, the better we can find candidates and stories you'll care about. {n} characters.",
      "80 character minimum met. Who you look up to and why helps us understand what you want from your representatives. {n} characters."
    ]
  }
}

export default class extends Controller {
  static targets = [
    "step", "progress", "prevButton", "nextButton", "submitButton",
    "locationInput", "fullName", "nameFlagged", "tosCheckbox", "navTos",
    // Civic issues targets
    "civicIssuesText", "civicIssuesCount",
    // Essay targets
    "grewUp", "grewUpCount",
    "civicAngerStory", "civicAngerStoryCount",
    "mostBroken", "mostBrokenCount",
    "influentialLeader", "influentialLeaderCount",
    // Elected official targets
    "electedOfficialCheckbox", "electedOfficialDetails",
    // Press member targets
    "pressCheckbox", "pressDetails",
    // Review targets
    "reviewFullName", "reviewLocation", "reviewCivicIssues",
    "reviewGrewUp", "reviewCivicAngerStory", "reviewMostBroken", "reviewInfluentialLeader"
  ]
  static values = { current: { type: Number, default: 0 }, total: Number }

  connect() {
    this.totalValue = this.stepTargets.length
    this.stepApprovals = {}
    this.essayApprovals = {}
    this.debounceTimers = {}
    this.priorExchanges = {}  // per step: array of {question, content} objects (max 5)
    this.evaluationPromises = {}  // track in-flight eval promises by key
    this.evaluationGeneration = 0  // incremented each next() call to discard stale results
    this.saveDraftTimer = null
    this.evaluating = false
    this.tosAccepted = false
    this.nameGateConfirmed = false
    this.nameGateValidatedValue = null
    this.encouragementIndexes = {}
    this.lastBucket = {}
    for (const field of Object.keys(ENCOURAGEMENTS)) {
      this.encouragementIndexes[field] = {
        under: Math.floor(Math.random() * 5),
        over: Math.floor(Math.random() * 5)
      }
      this.lastBucket[field] = null
    }
    this.restoreState()
    autosize(this.element.querySelectorAll("textarea"))
  }

  onNameInput() {
    if (this.hasFullNameTarget) {
      clearNameWarning(this.fullNameTarget.parentElement)
    }
    this.nameGateConfirmed = false
    this.nameGateValidatedValue = null
  }

  toggleElectedOfficial() {
    if (!this.hasElectedOfficialDetailsTarget) return
    const checked = this.electedOfficialCheckboxTarget.checked
    this.electedOfficialDetailsTarget.classList.toggle("hidden", !checked)
    const officeInput = this.electedOfficialDetailsTarget.querySelector("[name='elected_official_office']")
    if (officeInput) {
      officeInput.required = checked
      if (!checked) {
        officeInput.value = ""
        const jurisInput = this.electedOfficialDetailsTarget.querySelector("[name='elected_official_jurisdiction']")
        if (jurisInput) jurisInput.value = ""
      }
    }
    this.saveToStorage()
  }

  togglePress() {
    if (!this.hasPressDetailsTarget) return
    const checked = this.pressCheckboxTarget.checked
    this.pressDetailsTarget.classList.toggle("hidden", !checked)
    const outletInput = this.pressDetailsTarget.querySelector("[name='press_outlet']")
    if (outletInput) {
      outletInput.required = checked
      if (!checked) {
        outletInput.value = ""
        const roleInput = this.pressDetailsTarget.querySelector("[name='press_role']")
        if (roleInput) roleInput.value = ""
      }
    }
    this.saveToStorage()
  }

  // ── Server + localStorage state management ──

  restoreState() {
    // Always prefer localStorage — it has the most recent user state
    // (server save is debounced 1s so localStorage is often ahead)
    let data
    try { data = JSON.parse(localStorage.getItem(STORAGE_KEY)) } catch {}

    if (data && data.saved_at && (Date.now() - data.saved_at < 7 * 24 * 60 * 60 * 1000)) {
      this.restoreFromStorage()
    } else {
      // Clean up expired/invalid localStorage
      if (data) this.clearStorage()

      const serverStep = this.element.dataset.serverStep
      if (serverStep !== undefined && serverStep !== "") {
        const step = parseInt(serverStep, 10)
        this.seedApprovalsFromStep(step)
        this.showStep(step)
        this.updateAllEssayCounts()
        this.updateCivicIssuesCharCount()
        this.saveToStorage()
      } else {
        this.showStep(0)
      }
    }
  }

  // When seeding from server (no localStorage), infer which steps were
  // already Haiku-approved based on the step the user last reached.
  //
  //   Step 0: Location        (no evaluation)
  //   Step 1: Civic Issues    (evaluatable)
  //   Step 2: Essays          (4 essays, evaluatable)
  //   Step 3: Social          (no evaluation)
  //   Step 4: Review          (no evaluation)
  //
  // If current_step >= 2, civic issues (step 1) must have been approved.
  // If current_step >= 3, all 4 essays must have been approved.
  seedApprovalsFromStep(step) {
    if (step >= 2) {
      this.stepApprovals[1] = true
      const civicStep = this.stepTargets[1]
      const feedbackEl = civicStep?.querySelector(".step-feedback")
      if (feedbackEl) this.showFeedback(feedbackEl, { pass: true, comment: null })
    }
    if (step >= 3) {
      for (const name of ["grew_up", "civic_anger_story", "most_broken", "influential_leader"]) {
        this.essayApprovals[name] = true
        const essayDiv = this.element.querySelector(`[data-evaluatable-step="${name}"]`)
        const feedbackEl = essayDiv?.querySelector(".step-feedback")
        if (feedbackEl) this.showFeedback(feedbackEl, { pass: true, comment: null })
      }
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

    const fullName = this.element.querySelector("[name='user[name]']")?.value
    if (fullName) formData.append("user[name]", fullName)

    const location = this.element.querySelector("[name='membership[location]']")?.value
    if (location) formData.append("membership[location]", location)

    const civicIssues = this.element.querySelector("[name='membership[civic_issues]']")?.value
    if (civicIssues) formData.append("membership[civic_issues]", civicIssues)

    this.element.querySelectorAll("[name='membership[civic_issues_list][]']:checked").forEach(cb => {
      formData.append("membership[civic_issues_list][]", cb.value)
    })

    // TOS acceptance — check all instances (step 0 + nav area)
    const tosChecked = [...this.element.querySelectorAll("[name='accept_tos']")].some(cb => cb.checked)
    if (tosChecked) formData.append("accept_tos", "1")

    // Elected official fields
    const electedChecked = this.element.querySelector("[name='elected_official'][type='checkbox']")?.checked
    formData.append("elected_official", electedChecked ? "1" : "0")
    const electedOffice = this.element.querySelector("[name='elected_official_office']")?.value
    if (electedOffice) formData.append("elected_official_office", electedOffice)
    const electedJuris = this.element.querySelector("[name='elected_official_jurisdiction']")?.value
    if (electedJuris) formData.append("elected_official_jurisdiction", electedJuris)

    // Press member fields
    const pressChecked = this.element.querySelector("[name='member_of_press'][type='checkbox']")?.checked
    formData.append("member_of_press", pressChecked ? "1" : "0")
    const pressOutlet = this.element.querySelector("[name='press_outlet']")?.value
    if (pressOutlet) formData.append("press_outlet", pressOutlet)
    const pressRole = this.element.querySelector("[name='press_role']")?.value
    if (pressRole) formData.append("press_role", pressRole)

    // Essay fields
    for (const field of ["grew_up", "civic_anger_story", "most_broken", "influential_leader"]) {
      const el = this.element.querySelector(`[name='membership[${field}]']`)
      if (el?.value) formData.append(`membership[${field}]`, el.value)
    }

    return formData
  }

  // ── LocalStorage persistence ──

  saveToStorage() {
    // Gather evaluation results from in-memory state
    const evaluations = {}
    this.stepTargets.forEach((stepEl, index) => {
      const stepName = stepEl.dataset.evaluatableStep
      if (stepName && this.stepApprovals[index] !== undefined) {
        const feedbackEl = stepEl.querySelector(".step-feedback")
        const showingFeedback = feedbackEl && !feedbackEl.classList.contains("hidden") && !feedbackEl.dataset.checking
        evaluations[stepName] = {
          pass: this.stepApprovals[index],
          question: (!this.stepApprovals[index] && showingFeedback) ? feedbackEl.textContent : null,
          comment: (this.stepApprovals[index] && feedbackEl?.dataset.comment) || null
        }
      }
    })
    for (const [name, pass] of Object.entries(this.essayApprovals)) {
      const essayDiv = this.element.querySelector(`[data-evaluatable-step="${name}"]`)
      const feedbackEl = essayDiv?.querySelector(".step-feedback")
      const showingFeedback = feedbackEl && !feedbackEl.classList.contains("hidden") && !feedbackEl.dataset.checking
      evaluations[name] = {
        pass,
        question: (!pass && showingFeedback) ? feedbackEl.textContent : null,
        comment: (pass && feedbackEl?.dataset.comment) || null
      }
    }

    const data = {
      step: this.currentValue,
      full_name: this.element.querySelector("[name='user[name]']")?.value || "",
      location: this.element.querySelector("[name='membership[location]']")?.value || "",
      civic_issues_text: this.element.querySelector("[name='membership[civic_issues]']")?.value || "",
      civic_issues_checks: Array.from(this.element.querySelectorAll("[name='membership[civic_issues_list][]']:checked")).map(c => c.value),
      grew_up: this.hasGrewUpTarget ? this.grewUpTarget.value : "",
      civic_anger_story: this.hasCivicAngerStoryTarget ? this.civicAngerStoryTarget.value : "",
      most_broken: this.hasMostBrokenTarget ? this.mostBrokenTarget.value : "",
      influential_leader: this.hasInfluentialLeaderTarget ? this.influentialLeaderTarget.value : "",
      elected_official: this.element.querySelector("[name='elected_official'][type='checkbox']")?.checked || false,
      elected_official_office: this.element.querySelector("[name='elected_official_office']")?.value || "",
      elected_official_jurisdiction: this.element.querySelector("[name='elected_official_jurisdiction']")?.value || "",
      member_of_press: this.element.querySelector("[name='member_of_press'][type='checkbox']")?.checked || false,
      press_outlet: this.element.querySelector("[name='press_outlet']")?.value || "",
      press_role: this.element.querySelector("[name='press_role']")?.value || "",
      evaluations,
      saved_at: Date.now()
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)) } catch {}
    this.saveDraftToServer()
    // Track TOS acceptance (UI hides on next step transition, not immediately)
    if (!this.tosAccepted) {
      const tosChecked = [...this.element.querySelectorAll("[name='accept_tos']")].some(cb => cb.checked)
      if (tosChecked) this.tosAccepted = true
    }
  }

  restoreFromStorage() {
    let data
    try { data = JSON.parse(localStorage.getItem(STORAGE_KEY)) } catch {}

    if (!data) {
      this.showStep(0)
      return
    }

    if (Date.now() - data.saved_at > 7 * 24 * 60 * 60 * 1000) {
      localStorage.removeItem(STORAGE_KEY)
      this.showStep(0)
      return
    }

    const fullNameField = this.element.querySelector("[name='user[name]']")
    if (fullNameField && data.full_name) fullNameField.value = data.full_name

    const locationField = this.element.querySelector("[name='membership[location]']")
    if (locationField && data.location) locationField.value = data.location

    const civicIssuesField = this.element.querySelector("[name='membership[civic_issues]']")
    if (civicIssuesField && data.civic_issues_text) civicIssuesField.value = data.civic_issues_text

    if (this.hasGrewUpTarget && data.grew_up) this.grewUpTarget.value = data.grew_up
    if (this.hasCivicAngerStoryTarget && data.civic_anger_story) this.civicAngerStoryTarget.value = data.civic_anger_story
    if (this.hasMostBrokenTarget && data.most_broken) this.mostBrokenTarget.value = data.most_broken
    if (this.hasInfluentialLeaderTarget && data.influential_leader) this.influentialLeaderTarget.value = data.influential_leader

    // Restore elected official fields
    if (data.elected_official !== undefined) {
      const checkbox = this.element.querySelector("[name='elected_official'][type='checkbox']")
      if (checkbox) {
        checkbox.checked = data.elected_official
        this.toggleElectedOfficial()
      }
    }
    const officeField = this.element.querySelector("[name='elected_official_office']")
    if (officeField && (data.elected_official_office || data.elected_official_description)) {
      officeField.value = data.elected_official_office || data.elected_official_description || ""
    }
    const jurisField = this.element.querySelector("[name='elected_official_jurisdiction']")
    if (jurisField && data.elected_official_jurisdiction) jurisField.value = data.elected_official_jurisdiction

    // Restore press member fields
    if (data.member_of_press !== undefined) {
      const pressCheckbox = this.element.querySelector("[name='member_of_press'][type='checkbox']")
      if (pressCheckbox) {
        pressCheckbox.checked = data.member_of_press
        this.togglePress()
      }
    }
    const outletField = this.element.querySelector("[name='press_outlet']")
    if (outletField && data.press_outlet) outletField.value = data.press_outlet
    const pressRoleField = this.element.querySelector("[name='press_role']")
    if (pressRoleField && data.press_role) pressRoleField.value = data.press_role

    if (data.civic_issues_checks?.length) {
      this.element.querySelectorAll("[name='membership[civic_issues_list][]']").forEach(cb => {
        cb.checked = data.civic_issues_checks.includes(cb.value)
      })
    }
    // Restore cached evaluation results
    if (data.evaluations) {
      this.stepTargets.forEach((stepEl, index) => {
        const stepName = stepEl.dataset.evaluatableStep
        const cached = stepName && data.evaluations[stepName]
        if (cached) {
          this.stepApprovals[index] = cached.pass
          const feedbackEl = stepEl.querySelector(".step-feedback")
          if (feedbackEl) this.showFeedback(feedbackEl, cached)
        }
      })
      for (const name of ["grew_up", "civic_anger_story", "most_broken", "influential_leader"]) {
        const cached = data.evaluations[name]
        if (cached) {
          this.essayApprovals[name] = cached.pass
          const essayDiv = this.element.querySelector(`[data-evaluatable-step="${name}"]`)
          const feedbackEl = essayDiv?.querySelector(".step-feedback")
          if (feedbackEl) this.showFeedback(feedbackEl, cached)
        }
      }
    }

    this.updateAllEssayCounts()
    this.updateCivicIssuesCharCount()
    this.showStep(data.step || 0)
    autosize(this.element.querySelectorAll("textarea"))
  }

  clearStorage() {
    try { localStorage.removeItem(STORAGE_KEY) } catch {}
  }

  // Intercept form submit to validate all steps (catches localStorage restore with missing fields)
  async validateAndSubmit(event) {
    // Check step 0 required fields: name (if present) and location
    const nameField = this.element.querySelector("[name='user[name]']")
    const locationField = this.element.querySelector("[name='membership[location]']")

    const missingName = nameField && !nameField.value.trim()
    const missingLocation = locationField && !locationField.value.trim()

    if (missingName || missingLocation) {
      event.preventDefault()
      this.showStep(0)

      const field = missingName ? nameField : locationField
      const label = missingName ? "your name" : "your address"

      // Highlight and focus the missing field
      field.classList.add("ring-2", "ring-bridge/50")
      field.focus()
      setTimeout(() => field.classList.remove("ring-2", "ring-bridge/50"), 2000)

      this.showContinueTooltip(`Please fill in ${label} before submitting.`)
      return
    }

    // Name gate: block if warning showing without confirmation
    if (this.hasFullNameTarget) {
      const container = this.fullNameTarget.parentElement
      const warning = container?.querySelector("[data-name-gate-warning]")
      if (warning && !warning.querySelector(".name-gate-confirm")?.checked) {
        event.preventDefault()
        this.showStep(0)
        return
      }
    }

    // Name gate: validate if not yet validated (e.g. localStorage restore skipped step 0)
    if (this.hasFullNameTarget && this.fullNameTarget.value.trim() && !this.nameGateValidatedValue && !this.nameGateConfirmed) {
      event.preventDefault()
      const name = this.fullNameTarget.value.trim()

      // Disable submit to prevent rapid-click bypass (abort returns valid)
      if (this.hasSubmitButtonTarget) {
        this.submitButtonTarget.disabled = true
        this.submitButtonTarget.dataset.originalText = this.submitButtonTarget.textContent
        this.submitButtonTarget.textContent = "Checking..."
      }

      const result = await validateName(name)
      this.nameGateValidatedValue = name

      if (!result.valid) {
        // Re-enable button so user can submit after confirming
        if (this.hasSubmitButtonTarget) {
          this.submitButtonTarget.disabled = false
          this.submitButtonTarget.textContent = this.submitButtonTarget.dataset.originalText || "Submit"
        }
        this.showStep(0)
        const container = this.fullNameTarget.parentElement
        renderNameWarning(container, result, {
          onConfirm: () => {
            this.nameGateConfirmed = true
            if (this.hasNameFlaggedTarget) {
              this.nameFlaggedTarget.value = "1"
            }
          }
        })
        return
      }
      // Valid — re-submit (leave button disabled, form is submitting)
      this.element.requestSubmit()
      return
    }

    // TOS check
    const tosCheckboxes = this.element.querySelectorAll("[name='accept_tos']")
    if (tosCheckboxes.length > 0 && ![...tosCheckboxes].some(cb => cb.checked)) {
      event.preventDefault()
      this.showStep(0)
      this.showContinueTooltip("Please accept the Terms of Service before submitting.")
      return
    }

    this.clearStorage()
  }

  // ── Feedback display helpers ──

  showFeedback(feedbackEl, result) {
    delete feedbackEl.dataset.checking
    if (!result.pass && result.question) {
      feedbackEl.textContent = result.question
      delete feedbackEl.dataset.comment
      feedbackEl.classList.remove("hidden", "text-green-700")
      feedbackEl.classList.add("text-bridge")
    } else if (result.pass) {
      const comment = (result.comment || "Looks good!").replace(/^[\u2713\u2714\u2705✓✔]+\s*/g, "")
      feedbackEl.textContent = "\u2713 " + comment
      feedbackEl.dataset.comment = comment
      feedbackEl.classList.remove("hidden", "text-bridge")
      feedbackEl.classList.add("text-green-700")
    } else {
      delete feedbackEl.dataset.comment
      feedbackEl.classList.add("hidden")
    }
  }

  showChecking(feedbackEl) {
    if (!feedbackEl) return
    feedbackEl.dataset.checking = "true"
    feedbackEl.innerHTML = '<span class="inline-block animate-spin" style="font-size:0.75rem">&#9696;</span>'
    feedbackEl.classList.remove("hidden", "text-green-700", "text-bridge")
    feedbackEl.classList.add("text-hills")
  }

  // ── Inline Haiku evaluation (civic steps) ──

  onEvaluatableInput(event) {
    const stepIndex = this.currentValue
    this.stepApprovals[stepIndex] = false
    this.updateCivicIssuesCharCount()
    this.updateContinueState()
    this.hideContinueTooltip()
    this.saveToStorage()

    clearTimeout(this.debounceTimers[`step_${stepIndex}`])
    this.debounceTimers[`step_${stepIndex}`] = setTimeout(() => this.evaluateCurrentStep(), 2000)
  }

  onEvaluatableCheckboxChange() {
    const stepIndex = this.currentValue
    this.stepApprovals[stepIndex] = false
    this.updateContinueState()
    this.saveToStorage()

    clearTimeout(this.debounceTimers[`step_${stepIndex}`])
    this.debounceTimers[`step_${stepIndex}`] = setTimeout(() => this.evaluateCurrentStep(), 2000)
  }

  async evaluateCurrentStep() {
    const stepIndex = this.currentValue
    const promiseKey = `step_${stepIndex}`
    const promise = this._doEvaluateCurrentStep(stepIndex)
    this.evaluationPromises[promiseKey] = promise
    this.updateContinueState()
    try { await promise } finally {
      delete this.evaluationPromises[promiseKey]
      this.updateContinueState()
    }
  }

  async _doEvaluateCurrentStep(stepIndex) {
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
    this.showChecking(feedbackEl)

    try {
      const token = document.querySelector("meta[name='csrf-token']")?.content
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 10000)
      const response = await fetch("/membership/evaluate_step", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": token
        },
        body: JSON.stringify({ step: stepName, content, selections, prior_exchanges: this.priorExchanges[stepName] || [] }),
        signal: controller.signal
      })
      clearTimeout(timeoutId)

      if (!response.ok) {
        this.stepApprovals[stepIndex] = true
        this.updateContinueState()
        if (feedbackEl) feedbackEl.classList.add("hidden")
        return
      }

      const result = await response.json()
      this.stepApprovals[stepIndex] = result.pass
      if (result.question) {
        if (!this.priorExchanges[stepName]) this.priorExchanges[stepName] = []
        this.priorExchanges[stepName].push({ question: result.question, content })
        if (this.priorExchanges[stepName].length > 5) this.priorExchanges[stepName].shift()
      }
      if (feedbackEl) this.showFeedback(feedbackEl, result)

      this.updateContinueState()
      this.saveToStorage()
    } catch {
      this.stepApprovals[stepIndex] = true
      this.updateContinueState()
      if (feedbackEl) feedbackEl.classList.add("hidden")
    } finally {
      this.evaluating = false
    }
  }

  // ── Essay input handler (per-field hints + char count) ──

  onEssayInput(event) {
    const textarea = event.target
    const essayDiv = textarea.closest("[data-evaluatable-step]")
    const essayName = essayDiv?.dataset.evaluatableStep
    if (!essayName) return

    this.updateEssayCharCount(essayName)
    this.essayApprovals[essayName] = false
    this.updateContinueState()
    this.hideContinueTooltip()
    // Clear attention highlight when user starts typing
    const hintEl = essayDiv.querySelector("p")
    if (hintEl) hintEl.classList.remove("hint-attention")
    this.saveToStorage()

    clearTimeout(this.debounceTimers[essayName])
    this.debounceTimers[essayName] = setTimeout(() => this.evaluateEssay(essayName), 2000)
  }

  // ── Paste event handler (instant copy-paste detection) ──

  onEssayPaste(event) {
    const textarea = event.target
    const essayDiv = textarea.closest("[data-evaluatable-step]")
    const essayName = essayDiv?.dataset.evaluatableStep
    if (!essayName) return

    // Check after the paste event has updated the textarea value
    setTimeout(() => {
      const content = textarea.value.trim()
      const copyCheck = detectCopyPaste(essayDiv, content)
      if (copyCheck.blocked) {
        this.essayApprovals[essayName] = false
        const feedbackEl = essayDiv.querySelector(".step-feedback")
        if (feedbackEl) this.showFeedback(feedbackEl, { pass: false, question: COPY_PASTE_MESSAGE })
        this.updateContinueState()
        this.saveToStorage()
        // Cancel the debounced evaluation — no need to waste an LLM call
        clearTimeout(this.debounceTimers[essayName])
      }
    }, 0)
  }

  async evaluateEssay(essayName) {
    const promise = this._doEvaluateEssay(essayName)
    this.evaluationPromises[essayName] = promise
    this.updateContinueState()
    try { await promise } finally {
      delete this.evaluationPromises[essayName]
      this.updateContinueState()
    }
  }

  async _doEvaluateEssay(essayName) {
    const essayDiv = this.element.querySelector(`[data-evaluatable-step="${essayName}"]`)
    if (!essayDiv) return

    const textarea = essayDiv.querySelector("textarea")
    const content = textarea?.value?.trim()
    if (!content || content.length < 15) return

    const feedbackEl = essayDiv.querySelector(".step-feedback")

    // Copy-paste detection (before LLM call — instant, free, deterministic)
    const copyCheck = detectCopyPaste(essayDiv, content)
    if (copyCheck.blocked) {
      this.essayApprovals[essayName] = false
      if (feedbackEl) this.showFeedback(feedbackEl, { pass: false, question: COPY_PASTE_MESSAGE })
      this.updateContinueState()
      this.saveToStorage()
      return
    }

    this.showChecking(feedbackEl)

    try {
      const token = document.querySelector("meta[name='csrf-token']")?.content
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 10000)
      const response = await fetch("/membership/evaluate_step", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": token
        },
        body: JSON.stringify({ step: essayName, content, prior_exchanges: this.priorExchanges[essayName] || [] }),
        signal: controller.signal
      })
      clearTimeout(timeoutId)

      if (!response.ok) {
        this.essayApprovals[essayName] = true
        if (feedbackEl) feedbackEl.classList.add("hidden")
        return
      }

      const result = await response.json()
      this.essayApprovals[essayName] = result.pass
      if (result.question) {
        if (!this.priorExchanges[essayName]) this.priorExchanges[essayName] = []
        this.priorExchanges[essayName].push({ question: result.question, content })
        if (this.priorExchanges[essayName].length > 5) this.priorExchanges[essayName].shift()
      }
      if (feedbackEl) this.showFeedback(feedbackEl, result)

      this.updateContinueState()
      this.saveToStorage()
    } catch {
      this.essayApprovals[essayName] = true
      if (feedbackEl) feedbackEl.classList.add("hidden")
    }
  }

  updateEssayCharCount(essayName) {
    const targetMap = {
      grew_up: ["grewUp", "grewUpCount"],
      civic_anger_story: ["civicAngerStory", "civicAngerStoryCount"],
      most_broken: ["mostBroken", "mostBrokenCount"],
      influential_leader: ["influentialLeader", "influentialLeaderCount"]
    }

    const [fieldTarget, countTarget] = targetMap[essayName] || []
    if (!fieldTarget || !countTarget) return

    const hasField = this[`has${fieldTarget.charAt(0).toUpperCase() + fieldTarget.slice(1)}Target`]
    const hasCount = this[`has${countTarget.charAt(0).toUpperCase() + countTarget.slice(1)}Target`]
    if (!hasField || !hasCount) return

    const field = this[`${fieldTarget}Target`]
    const counter = this[`${countTarget}Target`]
    const len = field.value.length

    const bucket = len >= ESSAY_MIN_CHARS ? "over" : "under"
    const msgs = ENCOURAGEMENTS[essayName]?.[bucket]
    if (msgs) {
      if (this.lastBucket[essayName] !== null && this.lastBucket[essayName] !== bucket) {
        this.encouragementIndexes[essayName][bucket] = (this.encouragementIndexes[essayName][bucket] + 1) % msgs.length
      }
      this.lastBucket[essayName] = bucket
      counter.textContent = msgs[this.encouragementIndexes[essayName][bucket]].replace("{n}", len)
    } else {
      counter.textContent = `${len}/${ESSAY_MIN_CHARS} characters`
    }
    if (len >= ESSAY_MIN_CHARS) {
      counter.classList.remove("text-hills")
      counter.classList.add("text-green-700")
    } else {
      counter.classList.remove("text-green-700")
      counter.classList.add("text-hills")
    }
  }

  updateAllEssayCounts() {
    for (const name of ["grew_up", "civic_anger_story", "most_broken", "influential_leader"]) {
      this.updateEssayCharCount(name)
    }
  }

  updateCivicIssuesCharCount() {
    if (!this.hasCivicIssuesTextTarget || !this.hasCivicIssuesCountTarget) return
    const len = this.civicIssuesTextTarget.value.length
    const field = "civic_issues"
    const bucket = len >= ESSAY_MIN_CHARS ? "over" : "under"
    const msgs = ENCOURAGEMENTS[field]?.[bucket]
    if (msgs) {
      if (this.lastBucket[field] !== null && this.lastBucket[field] !== bucket) {
        this.encouragementIndexes[field][bucket] = (this.encouragementIndexes[field][bucket] + 1) % msgs.length
      }
      this.lastBucket[field] = bucket
      this.civicIssuesCountTarget.textContent = msgs[this.encouragementIndexes[field][bucket]].replace("{n}", len)
    } else {
      this.civicIssuesCountTarget.textContent = `${len}/${ESSAY_MIN_CHARS} characters`
    }
    if (len >= ESSAY_MIN_CHARS) {
      this.civicIssuesCountTarget.classList.remove("text-hills")
      this.civicIssuesCountTarget.classList.add("text-green-700")
    } else {
      this.civicIssuesCountTarget.classList.remove("text-green-700")
      this.civicIssuesCountTarget.classList.add("text-hills")
    }
  }

  isEvaluatableStep(index) {
    return this.stepTargets[index]?.dataset.evaluatableStep != null
  }

  isEssayStep(index) {
    return this.stepTargets[index]?.dataset.evaluatableGroup === "essays"
  }

  isSocialStep(index) {
    return this.stepTargets[index]?.dataset.socialStep === "true"
  }

  allEssaysApproved() {
    return ESSAY_FIELDS.every(f => this.essayApprovals[f])
  }

  updateContinueState() {
    if (!this.hasNextButtonTarget) return
    const stepIndex = this.currentValue

    let blocked = false
    if (this.isEvaluatableStep(stepIndex) && !this.stepApprovals[stepIndex]) {
      blocked = true
    }
    if (this.isEssayStep(stepIndex) && !this.allEssaysApproved()) {
      blocked = true
    }

    if (blocked) {
      this.nextButtonTarget.classList.add("btn-blocked")
      this.nextButtonTarget.classList.remove("opacity-50") // clean up legacy class
    } else {
      this.nextButtonTarget.classList.remove("btn-blocked", "opacity-50")
    }

    this.updateEssayProgress()
  }

  // ── Essay progress status below Continue button ──

  hasPendingEvaluations() {
    return Object.keys(this.evaluationPromises).length > 0
  }

  updateEssayProgress() {
    const buttonContainer = this.nextButtonTarget.closest(".pt-4")
    if (!buttonContainer) return
    let statusEl = buttonContainer.querySelector(".eval-status")

    // Only show on essay step
    if (!this.isEssayStep(this.currentValue)) {
      if (statusEl) statusEl.remove()
      return
    }

    const approvedCount = ESSAY_FIELDS.filter(f => this.essayApprovals[f]).length
    const allApproved = approvedCount === ESSAY_FIELDS.length
    const hasPending = this.hasPendingEvaluations()

    // All approved — remove status, button is active
    if (allApproved && !hasPending) {
      if (statusEl) statusEl.remove()
      return
    }

    // Create status element if needed
    if (!statusEl) {
      statusEl = document.createElement("p")
      statusEl.className = "eval-status text-sm text-hills mt-2 text-right"
      const buttonRow = this.nextButtonTarget.closest(".flex")
      buttonRow.insertAdjacentElement("afterend", statusEl)
    }

    if (hasPending) {
      statusEl.innerHTML = '<span class="inline-block animate-spin mr-1" style="font-size:0.6rem">&#9696;</span> Reviewing your answers\u2026'
    } else {
      statusEl.textContent = `${approvedCount} of ${ESSAY_FIELDS.length} reviewed \u2014 keep going`
    }
  }

  scrollToFirstProblemEssay() {
    for (const name of ESSAY_FIELDS) {
      if (!this.essayApprovals[name]) {
        const essayDiv = this.element.querySelector(`[data-evaluatable-step="${name}"]`)
        if (essayDiv) {
          essayDiv.scrollIntoView({ behavior: "smooth", block: "center" })
          const textarea = essayDiv.querySelector("textarea")
          if (textarea) {
            textarea.classList.add("ring-2", "ring-bridge/50")
            setTimeout(() => textarea.classList.remove("ring-2", "ring-bridge/50"), 2000)
          }
          // Highlight the hint text below the textarea — persists until user types
          const hintEl = essayDiv.querySelector("p")
          if (hintEl) {
            hintEl.classList.remove("hint-attention")
            void hintEl.offsetWidth // force reflow to restart animation
            hintEl.classList.add("hint-attention")
          }
        }
        break
      }
    }
  }

  // ── Button spinner + contextual tooltip ──

  showButtonSpinner() {
    if (!this.hasNextButtonTarget) return
    this.nextButtonTarget.disabled = true
    this.nextButtonTarget.dataset.originalText = this.nextButtonTarget.innerHTML
    this.nextButtonTarget.innerHTML = `
      <svg class="animate-spin h-5 w-5 mx-auto" viewBox="0 0 24 24" fill="none">
        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
      </svg>`
    this.nextButtonTarget.classList.add("cursor-wait")
  }

  hideButtonSpinner() {
    if (!this.hasNextButtonTarget) return
    this.nextButtonTarget.disabled = false
    const original = this.nextButtonTarget.dataset.originalText
    if (original) {
      this.nextButtonTarget.innerHTML = original
      delete this.nextButtonTarget.dataset.originalText
    }
    this.nextButtonTarget.classList.remove("cursor-wait")
  }

  showContinueTooltip(message) {
    this.hideContinueTooltip()
    const wrapper = document.createElement("div")
    wrapper.className = "continue-tooltip"
    wrapper.innerHTML = `
      <div class="absolute -top-[10px] right-6 w-0 h-0 border-l-[10px] border-r-[10px] border-b-[10px] border-transparent border-b-bridge"></div>
      <div class="flex items-center gap-3">
        <p class="text-sm font-semibold flex-1">${this._escapeHtml(message)}</p>
        <button type="button" data-action="click->membership-form#dismissTooltip" class="hover:bg-white/20 rounded-full p-1 transition-colors flex-shrink-0">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
          </svg>
        </button>
      </div>`
    const buttonContainer = this.nextButtonTarget.closest(".pt-4")
    buttonContainer.appendChild(wrapper)
    requestAnimationFrame(() => wrapper.classList.add("continue-tooltip--visible"))
  }

  hideContinueTooltip() {
    const existing = this.element.querySelector(".continue-tooltip")
    if (!existing) return
    existing.classList.remove("continue-tooltip--visible")
    existing.classList.add("continue-tooltip--fading")
    setTimeout(() => existing.remove(), 300)
  }

  dismissTooltip() {
    this.hideContinueTooltip()
  }

  _escapeHtml(text) {
    const div = document.createElement("div")
    div.textContent = text
    return div.innerHTML
  }

  getFailureMessage() {
    const stepIndex = this.currentValue
    if (this.isEssayStep(stepIndex)) {
      const problems = []
      for (const name of ESSAY_FIELDS) {
        if (this.essayApprovals[name]) continue
        const essayDiv = this.element.querySelector(`[data-evaluatable-step="${name}"]`)
        const textarea = essayDiv?.querySelector("textarea")
        const len = textarea?.value?.trim().length || 0
        const label = ESSAY_LABELS[name]
        if (len < ESSAY_MIN_CHARS) {
          problems.push(`${label} (${len}/${ESSAY_MIN_CHARS} chars)`)
        } else {
          problems.push(`${label} \u2014 add more detail`)
        }
      }
      if (problems.length === 0) return "Finishing review of your answers\u2026"
      return `Still needs work: ${problems.join(", ")}`
    }
    return "Please add a bit more detail."
  }

  // ── Navigation ──

  async next() {
    const stepIndex = this.currentValue

    // Guard: if spinner is showing (evaluating), ignore duplicate clicks
    if (this.hasNextButtonTarget && this.nextButtonTarget.disabled) return

    // Name gate: require checkbox confirmation if warning is showing
    if (stepIndex === 0 && this.hasFullNameTarget) {
      const container = this.fullNameTarget.parentElement
      const warning = container?.querySelector("[data-name-gate-warning]")
      if (warning && !warning.querySelector(".name-gate-confirm")?.checked) {
        return
      }
    }

    // Name gate: check on step 0 when name field is visible
    if (stepIndex === 0 && this.hasFullNameTarget && this.fullNameTarget.value.trim()) {
      const name = this.fullNameTarget.value.trim()
      if (name !== this.nameGateValidatedValue && !this.nameGateConfirmed) {
        this.showButtonSpinner()
        const result = await validateName(name)
        this.hideButtonSpinner()
        this.nameGateValidatedValue = name

        if (!result.valid) {
          const container = this.fullNameTarget.parentElement
          renderNameWarning(container, result, {
            onConfirm: () => {
              this.nameGateConfirmed = true
            }
          })
          return
        }
      } else if (!this.nameGateConfirmed && !this.nameGateValidatedValue) {
        this.showButtonSpinner()
        const result = await validateName(name)
        this.hideButtonSpinner()
        this.nameGateValidatedValue = name

        if (!result.valid) {
          const container = this.fullNameTarget.parentElement
          renderNameWarning(container, result, {
            onConfirm: () => {
              this.nameGateConfirmed = true
            }
          })
          return
        }
      }
    }

    // Civic steps: require approval
    if (this.isEvaluatableStep(stepIndex) && !this.isEssayStep(stepIndex)) {
      const textarea = this.stepTargets[stepIndex]?.querySelector("textarea")
      const hasText = textarea && textarea.value.trim().length > 0

      // No text yet — guide the user to the textarea
      if (!hasText) {
        const checkboxes = this.stepTargets[stepIndex]?.querySelectorAll("input[type='checkbox']:checked")
        if (checkboxes?.length > 0) {
          this.showContinueTooltip("Tell us more about what matters to you \u2014 we\u2019ll personalize your experience and connect you with members who care about the same things.")
        } else {
          this.showContinueTooltip("Select at least one issue and tell us why it matters to you.")
        }
        textarea?.focus()
        return
      }

      if (!this.stepApprovals[stepIndex]) {
        this.hideContinueTooltip()
        this.showButtonSpinner()
        const generation = ++this.evaluationGeneration

        const promiseKey = `step_${stepIndex}`
        clearTimeout(this.debounceTimers[promiseKey])
        const promise = this.evaluationPromises[promiseKey] || this.evaluateCurrentStep()
        await promise

        this.hideButtonSpinner()
        if (generation !== this.evaluationGeneration) return  // stale — user navigated away

        if (this.stepApprovals[stepIndex]) {
          if (this.validateCurrentStep()) {
            this.showStep(this.currentValue + 1)
            this.saveToStorage()
          }
        } else {
          this.showContinueTooltip(this.getFailureMessage())
        }
        return
      }
    }

    // Essay step: batch gate
    if (this.isEssayStep(stepIndex)) {
      if (!this.allEssaysApproved()) {
        this.hideContinueTooltip()
        this.showButtonSpinner()
        const generation = ++this.evaluationGeneration

        const promises = []
        for (const name of ESSAY_FIELDS) {
          if (!this.essayApprovals[name]) {
            clearTimeout(this.debounceTimers[name])
            // Piggyback on in-flight promise or fire new
            promises.push(this.evaluationPromises[name] || this.evaluateEssay(name))
          }
        }
        await Promise.all(promises)

        this.hideButtonSpinner()
        if (generation !== this.evaluationGeneration) return  // stale

        if (this.allEssaysApproved()) {
          if (this.validateCurrentStep()) {
            this.showStep(this.currentValue + 1)
            this.saveToStorage()
          }
        } else {
          this.showContinueTooltip(this.getFailureMessage())
          this.scrollToFirstProblemEssay()
        }
        return
      }
    }

    if (this.validateCurrentStep()) {
      this.showStep(this.currentValue + 1)
      this.saveToStorage()
    }
  }

  prev() {
    this.hideContinueTooltip()
    this.showStep(this.currentValue - 1)
    this.saveToStorage()
  }

  goToStep(event) {
    const step = parseInt(event.currentTarget.dataset.step)
    this.hideContinueTooltip()
    this.showStep(step)
    this.saveToStorage()
  }

  showStep(index) {
    if (index >= this.totalValue) index = this.totalValue - 1
    this.currentValue = index
    this.stepTargets.forEach((step, i) => {
      step.classList.toggle("hidden", i !== index)
    })
    // Recalculate autosize for newly-visible textareas (can't measure while hidden)
    const visibleTextareas = this.stepTargets[index].querySelectorAll("textarea")
    if (visibleTextareas.length) autosize.update(visibleTextareas)
    if (index === this.totalValue - 1) this.populateReview()
    // Show nav TOS checkbox on steps 1+ (step 0 has its own), hide once accepted
    if (this.hasNavTosTarget) {
      this.navTosTarget.classList.toggle("hidden", index === 0 || this.tosAccepted)
    }
    this.updateProgress()
    this.updateButtons()
    this.updateContinueState()
    this.hideContinueTooltip()
    this.hideButtonSpinner()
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
      if (field.type === "checkbox") {
        if (!field.checked) {
          field.classList.add("border-red-400")
          valid = false
        } else {
          field.classList.remove("border-red-400")
        }
      } else if (!field.value.trim()) {
        field.classList.add("border-red-400")
        valid = false
      } else {
        field.classList.remove("border-red-400")
      }
    })

    // TOS checkbox — check all instances (step 0 has one, nav area may have another)
    const tosCheckboxes = this.element.querySelectorAll("[name='accept_tos']")
    if (tosCheckboxes.length > 0 && ![...tosCheckboxes].some(cb => cb.checked)) {
      this.showContinueTooltip("Please accept the Terms of Service to continue.")
      valid = false
    }

    // Civic issues step: require at least one checkbox
    if (this.isEvaluatableStep(this.currentValue) && !this.isEssayStep(this.currentValue)) {
      const checkboxes = currentStep.querySelectorAll("input[type='checkbox']:checked")
      if (checkboxes.length === 0) {
        this.showContinueTooltip("Please select at least one civic issue.")
        valid = false
      }
    }

    // Essay step: validate char min
    if (this.isEssayStep(this.currentValue)) {
      const essayTextareas = currentStep.querySelectorAll("textarea")
      essayTextareas.forEach(textarea => {
        if (textarea.value.trim().length < ESSAY_MIN_CHARS) {
          textarea.classList.add("border-red-400")
          valid = false
        } else {
          textarea.classList.remove("border-red-400")
        }
      })
    }

    return valid
  }

  // Escape HTML, then apply safe formatting: paragraphs, bold, italic.
  // No images, links, or other HTML allowed.
  simpleFormat(text) {
    if (!text || !text.trim()) return "Not provided"
    // 1. Escape all HTML
    let formatted = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
    // 2. Bold: **text** (process before italic)
    formatted = formatted.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    // 3. Italic: *text* (single *, not adjacent to another *)
    formatted = formatted.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, "<em>$1</em>")
    // 4. Paragraphs from double newlines, <br> from single
    return formatted
      .split(/\n{2,}/)
      .map(p => `<p>${p.replace(/\n/g, "<br>")}</p>`)
      .join("")
  }

  populateReview() {
    const fullNameField = this.element.querySelector("[name='user[name]']")
    if (this.hasReviewFullNameTarget) {
      this.reviewFullNameTarget.textContent = fullNameField?.value || ""
    }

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
      const combined = parts.join(", ")
      this.reviewCivicIssuesTarget.innerHTML = this.simpleFormat(combined)
    }

    if (this.hasReviewGrewUpTarget && this.hasGrewUpTarget) {
      this.reviewGrewUpTarget.innerHTML = this.simpleFormat(this.grewUpTarget.value)
    }
    if (this.hasReviewCivicAngerStoryTarget && this.hasCivicAngerStoryTarget) {
      this.reviewCivicAngerStoryTarget.innerHTML = this.simpleFormat(this.civicAngerStoryTarget.value)
    }
    if (this.hasReviewMostBrokenTarget && this.hasMostBrokenTarget) {
      this.reviewMostBrokenTarget.innerHTML = this.simpleFormat(this.mostBrokenTarget.value)
    }
    if (this.hasReviewInfluentialLeaderTarget && this.hasInfluentialLeaderTarget) {
      this.reviewInfluentialLeaderTarget.innerHTML = this.simpleFormat(this.influentialLeaderTarget.value)
    }

  }
}
