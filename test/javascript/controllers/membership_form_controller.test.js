import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import autosize from "autosize"

// Mock name_gate module before importing controller
vi.mock("lib/name_gate", () => ({
  validateName: vi.fn(() => Promise.resolve({ valid: true, reason: "valid", message: "" })),
  renderNameWarning: vi.fn(),
  clearNameWarning: vi.fn()
}))

import MembershipFormController from "controllers/membership_form_controller"
import { validateName, renderNameWarning } from "lib/name_gate"

const STORAGE_KEY = "garryslist_membership_draft"

// Mock localStorage since jsdom's implementation is incomplete
const store = {}
const localStorageMock = {
  getItem: vi.fn(key => store[key] ?? null),
  setItem: vi.fn((key, value) => { store[key] = String(value) }),
  removeItem: vi.fn(key => { delete store[key] }),
  clear: vi.fn(() => { for (const k of Object.keys(store)) delete store[k] })
}
Object.defineProperty(globalThis, "localStorage", { value: localStorageMock, writable: true })

function resetStore() {
  for (const k of Object.keys(store)) delete store[k]
}

function buildFormHTML({ serverStep = null, checkedIssues = [], fieldValues = {}, showNameField = false, showTos = false } = {}) {
  const serverStepAttr = serverStep !== null ? `data-server-step="${serverStep}"` : ""
  const issueLabels = ["Housing", "Public Safety", "Education", "Pro-Technology", "Taxes", "Transit"]

  return `
    <form data-controller="membership-form" ${serverStepAttr} data-membership-form-current-value="0">
      <div data-membership-form-target="progress" style="width: 16.7%"></div>

      <!-- Step 0: Name + Location -->
      <div data-membership-form-target="step">
        ${showNameField ? `<div data-membership-form-target="nameContainer"><input name="user[name]" data-membership-form-target="fullName" value="${fieldValues.full_name || ''}" required><input type="hidden" name="name_flagged" value="" data-membership-form-target="nameFlagged"></div>` : ''}
        <input name="membership[location]" data-membership-form-target="locationInput" value="${fieldValues.location || ''}">
        <div>
          <label>
            <input type="checkbox" name="elected_official" value="1"
              ${fieldValues.elected_official ? "checked" : ""}
              data-membership-form-target="electedOfficialCheckbox"
              data-action="change->membership-form#toggleElectedOfficial">
            I am an elected official or a candidate running for office
          </label>
          <div data-membership-form-target="electedOfficialDetails" class="${fieldValues.elected_official ? '' : 'hidden'}">
            <input type="text" name="elected_official_office"
              ${fieldValues.elected_official ? "required" : ""}
              placeholder="e.g. Supervisor, Mayor, Council Member"
              value="${fieldValues.elected_official_office || ''}">
            <input type="text" name="elected_official_jurisdiction"
              placeholder="e.g. San Francisco, CA"
              value="${fieldValues.elected_official_jurisdiction || ''}">
          </div>
        </div>
        <div>
          <label>
            <input type="checkbox" name="member_of_press" value="1"
              ${fieldValues.member_of_press ? "checked" : ""}
              data-membership-form-target="pressCheckbox"
              data-action="change->membership-form#togglePress">
            I am a member of the press / media
          </label>
          <div data-membership-form-target="pressDetails" class="${fieldValues.member_of_press ? '' : 'hidden'}">
            <input type="text" name="press_outlet"
              ${fieldValues.member_of_press ? "required" : ""}
              placeholder="e.g. SF Chronicle, KQED"
              value="${fieldValues.press_outlet || ''}">
            <input type="text" name="press_role"
              placeholder="e.g. Reporter, Editor"
              value="${fieldValues.press_role || ''}">
          </div>
        </div>
        ${showTos ? `<div class="mt-4"><label><input type="checkbox" name="accept_tos" value="1" data-membership-form-target="tosCheckbox" data-action="change->membership-form#saveToStorage"> I accept the Terms of Service</label></div>` : ''}
      </div>

      <!-- Step 1: Civic Issues -->
      <div data-membership-form-target="step" data-evaluatable-step="civic_issues" class="hidden">
        ${issueLabels.map(issue => `
          <label>
            <input type="checkbox" name="membership[civic_issues_list][]" value="${issue}"
              ${checkedIssues.includes(issue) ? "checked" : ""}
              data-action="change->membership-form#onEvaluatableCheckboxChange">
            ${issue}
          </label>
        `).join("")}
        <textarea name="membership[civic_issues]" data-membership-form-target="civicIssuesText" data-action="input->membership-form#onEvaluatableInput">${fieldValues.civic_issues || ''}</textarea>
        <p data-membership-form-target="civicIssuesCount">0/80 characters</p>
        <div class="step-feedback hidden"></div>
      </div>

      <!-- Step 2: Essays -->
      <div data-membership-form-target="step" data-evaluatable-group="essays" class="hidden">
        <div data-evaluatable-step="grew_up">
          <textarea name="membership[grew_up]" data-membership-form-target="grewUp" data-action="input->membership-form#onEssayInput">${fieldValues.grew_up || ''}</textarea>
          <p data-membership-form-target="grewUpCount">0/80 characters</p>
          <div class="step-feedback hidden"></div>
        </div>
        <div data-evaluatable-step="civic_anger_story">
          <textarea name="membership[civic_anger_story]" data-membership-form-target="civicAngerStory" data-action="input->membership-form#onEssayInput">${fieldValues.civic_anger_story || ''}</textarea>
          <p data-membership-form-target="civicAngerStoryCount">0/80 characters</p>
          <div class="step-feedback hidden"></div>
        </div>
        <div data-evaluatable-step="most_broken">
          <textarea name="membership[most_broken]" data-membership-form-target="mostBroken" data-action="input->membership-form#onEssayInput">${fieldValues.most_broken || ''}</textarea>
          <p data-membership-form-target="mostBrokenCount">0/80 characters</p>
          <div class="step-feedback hidden"></div>
        </div>
        <div data-evaluatable-step="influential_leader">
          <textarea name="membership[influential_leader]" data-membership-form-target="influentialLeader" data-action="input->membership-form#onEssayInput">${fieldValues.influential_leader || ''}</textarea>
          <p data-membership-form-target="influentialLeaderCount">0/80 characters</p>
          <div class="step-feedback hidden"></div>
        </div>
      </div>

      <!-- Step 3: Social -->
      <div data-membership-form-target="step" data-social-step="true" class="hidden"></div>

      <!-- Step 4: Review -->
      <div data-membership-form-target="step" class="hidden">
        <span data-membership-form-target="reviewFullName"></span>
        <span data-membership-form-target="reviewLocation"></span>
        <div data-membership-form-target="reviewCivicIssues"></div>
        <div data-membership-form-target="reviewGrewUp"></div>
        <div data-membership-form-target="reviewCivicAngerStory"></div>
        <div data-membership-form-target="reviewMostBroken"></div>
        <div data-membership-form-target="reviewInfluentialLeader"></div>
      </div>

      <div class="pt-4">
        ${showTos ? `<div data-membership-form-target="navTos" class="hidden"><label><input type="checkbox" name="accept_tos" value="1" data-action="change->membership-form#saveToStorage"> I accept the Terms of Service</label></div>` : ''}
        <div class="flex items-center justify-between">
          <button type="button" data-membership-form-target="prevButton" data-action="click->membership-form#prev" class="hidden">Back</button>
          <button type="button" data-membership-form-target="nextButton" data-action="click->membership-form#next">Continue</button>
          <input type="submit" data-membership-form-target="submitButton" class="hidden" value="Submit">
        </div>
      </div>
    </form>
  `
}

let application

// Wait for Stimulus MutationObserver to fire
function tick() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

async function startApp(html) {
  document.body.innerHTML = html
  application = Application.start()
  application.register("membership-form", MembershipFormController)
  await tick()
  const el = document.querySelector("[data-controller='membership-form']")
  return el
}

function getController(element) {
  return application.getControllerForElementAndIdentifier(element, "membership-form")
}

function getCheckboxes(name) {
  return document.querySelectorAll(`[name='membership[${name}][]']`)
}

function getCheckedValues(name) {
  return Array.from(document.querySelectorAll(`[name='membership[${name}][]']:checked`)).map(c => c.value)
}

function getStoredData() {
  const raw = localStorage.getItem(STORAGE_KEY)
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

beforeEach(() => {
  resetStore()
  vi.clearAllMocks()
  document.body.innerHTML = ""
  // Stub fetch for auto-save
  global.fetch = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }))
  // Stub CSRF meta tag
  const meta = document.createElement("meta")
  meta.name = "csrf-token"
  meta.content = "test-token"
  document.head.appendChild(meta)
})

afterEach(() => {
  vi.useRealTimers()
  if (application) {
    application.stop()
    application = null
  }
  resetStore()
  document.head.querySelector("meta[name='csrf-token']")?.remove()
})

describe("MembershipFormController", () => {
  describe("saveToStorage", () => {
    it("saves checkbox state to localStorage", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      const checkboxes = getCheckboxes("civic_issues_list")
      checkboxes[0].checked = true  // Housing
      checkboxes[2].checked = true  // Education

      controller.saveToStorage()

      const stored = getStoredData()
      expect(stored).not.toBeNull()
      expect(stored.civic_issues_checks).toEqual(["Housing", "Education"])
    })

    it("saves textarea text separately from checkboxes", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      const checkboxes = getCheckboxes("civic_issues_list")
      checkboxes[0].checked = true

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "I care about affordable housing"

      controller.saveToStorage()

      const stored = getStoredData()
      expect(stored.civic_issues_checks).toEqual(["Housing"])
      expect(stored.civic_issues_text).toBe("I care about affordable housing")
    })

    it("saves empty array when no checkboxes checked", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      controller.saveToStorage()

      const stored = getStoredData()
      expect(stored.civic_issues_checks).toEqual([])
    })

    it("triggers server save after localStorage save", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Install fake timers AFTER startApp (tick() needs real setTimeout)
      vi.useFakeTimers()

      controller.saveToStorage()

      // Server save is debounced at 1000ms
      vi.advanceTimersByTime(1000)
      await vi.runAllTimersAsync()

      expect(global.fetch).toHaveBeenCalledWith("/membership", expect.objectContaining({
        method: "PATCH"
      }))

      vi.useRealTimers()
    })
  })

  describe("restoreFromStorage", () => {
    it("restores checkbox state from localStorage", async () => {
      // Pre-seed localStorage
      const data = {
        step: 1,
        location: "123 Main St",
        civic_issues_text: "Housing matters",
        civic_issues_checks: ["Housing", "Education"],
        grew_up: "",
        civic_anger_story: "",
        most_broken: "",
        influential_leader: "",
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      // Start app WITHOUT serverStep → triggers restoreFromStorage
      await startApp(buildFormHTML())

      expect(getCheckedValues("civic_issues_list")).toEqual(["Housing", "Education"])
    })

    it("restores textarea text from localStorage", async () => {
      const data = {
        step: 0,
        location: "456 Oak Ave",
        civic_issues_text: "I care about transit",
        civic_issues_checks: [],
        grew_up: "SF native",
        civic_anger_story: "Potholes everywhere",
        most_broken: "The transit system",
        influential_leader: "Someone inspiring",
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      expect(document.querySelector("[name='membership[civic_issues]']").value).toBe("I care about transit")
      expect(document.querySelector("[name='membership[location]']").value).toBe("456 Oak Ave")
    })

    it("does not restore expired localStorage data (>7 days)", async () => {
      const data = {
        step: 1,
        civic_issues_checks: ["Housing"],
        civic_issues_text: "old data",
        saved_at: Date.now() - 8 * 24 * 60 * 60 * 1000 // 8 days ago
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      expect(getCheckedValues("civic_issues_list")).toEqual([])
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it("starts at step 0 when no stored data", async () => {
      await startApp(buildFormHTML())
      const steps = document.querySelectorAll("[data-membership-form-target='step']")
      expect(steps[0].classList.contains("hidden")).toBe(false)
      expect(steps[1].classList.contains("hidden")).toBe(true)
    })
  })

  describe("restoreState with serverStep", () => {
    it("prefers localStorage over serverStep when localStorage has recent data", async () => {
      // Pre-seed localStorage with more recent data
      const data = {
        step: 2,
        civic_issues_checks: ["Transit", "Taxes"],
        civic_issues_text: "localStorage data",
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      // Server says step 1, but localStorage says step 2 (essays)
      await startApp(buildFormHTML({ serverStep: 1, checkedIssues: ["Housing"] }))

      // Should use localStorage data (step 2 = essays now) — DOM order for checks
      const steps = document.querySelectorAll("[data-membership-form-target='step']")
      expect(steps[2].classList.contains("hidden")).toBe(false)
      expect(getCheckedValues("civic_issues_list")).toEqual(["Taxes", "Transit"])
    })

    it("falls back to serverStep when localStorage is empty", async () => {
      await startApp(buildFormHTML({ serverStep: 2 }))

      const steps = document.querySelectorAll("[data-membership-form-target='step']")
      expect(steps[0].classList.contains("hidden")).toBe(true)
      expect(steps[2].classList.contains("hidden")).toBe(false)
    })

    it("falls back to serverStep when localStorage is expired", async () => {
      const data = {
        step: 3,
        civic_issues_checks: ["Housing"],
        saved_at: Date.now() - 8 * 24 * 60 * 60 * 1000 // 8 days ago
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML({ serverStep: 1 }))

      const steps = document.querySelectorAll("[data-membership-form-target='step']")
      expect(steps[1].classList.contains("hidden")).toBe(false)
    })

    it("falls back to step 0 when no localStorage and no serverStep", async () => {
      await startApp(buildFormHTML())

      const steps = document.querySelectorAll("[data-membership-form-target='step']")
      expect(steps[0].classList.contains("hidden")).toBe(false)
      expect(steps[1].classList.contains("hidden")).toBe(true)
    })
  })

  describe("server draft seeding", () => {
    it("seeds localStorage from server-pre-filled form when localStorage is empty", async () => {
      await startApp(buildFormHTML({
        serverStep: 2,
        checkedIssues: ["Housing", "Transit"],
        fieldValues: {
          location: "San Francisco, CA",
          civic_issues: "Housing is important",
          grew_up: "Bay Area native",
          civic_anger_story: "Car break-ins",
          most_broken: "Permitting",
          influential_leader: "Lee Kuan Yew"
        }
      }))

      const stored = getStoredData()
      expect(stored).not.toBeNull()
      expect(stored.location).toBe("San Francisco, CA")
      expect(stored.civic_issues_text).toBe("Housing is important")
      expect(stored.civic_issues_checks).toEqual(["Housing", "Transit"])
      expect(stored.grew_up).toBe("Bay Area native")
      expect(stored.step).toBe(2)
    })

    it("infers civic_issues approval when serverStep >= 2", async () => {
      const el = await startApp(buildFormHTML({
        serverStep: 2,
        checkedIssues: ["Housing"],
        fieldValues: { location: "SF", civic_issues: "Housing" }
      }))
      const controller = getController(el)

      expect(controller.stepApprovals[1]).toBe(true)
    })

    it("infers all essay approvals when serverStep >= 3", async () => {
      const longText = "a".repeat(140)
      const el = await startApp(buildFormHTML({
        serverStep: 3,
        fieldValues: {
          location: "SF",
          civic_issues: "Housing",
          grew_up: longText,
          civic_anger_story: longText,
          most_broken: longText,
          influential_leader: longText
        }
      }))
      const controller = getController(el)

      expect(controller.essayApprovals["grew_up"]).toBe(true)
      expect(controller.essayApprovals["civic_anger_story"]).toBe(true)
      expect(controller.essayApprovals["most_broken"]).toBe(true)
      expect(controller.essayApprovals["influential_leader"]).toBe(true)
    })

    it("does not infer essay approvals when serverStep < 3", async () => {
      const el = await startApp(buildFormHTML({
        serverStep: 2,
        fieldValues: { location: "SF", civic_issues: "Housing" }
      }))
      const controller = getController(el)

      expect(controller.essayApprovals["grew_up"]).toBeUndefined()
    })

    it("does not infer civic_issues approval when serverStep < 2", async () => {
      const el = await startApp(buildFormHTML({
        serverStep: 1,
        fieldValues: { location: "SF" }
      }))
      const controller = getController(el)

      expect(controller.stepApprovals[1]).toBeUndefined()
    })

    it("does not seed when localStorage has recent data", async () => {
      const data = {
        step: 0,
        location: "Oakland, CA",
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      const el = await startApp(buildFormHTML({
        serverStep: 3,
        fieldValues: { location: "San Francisco, CA" }
      }))
      const controller = getController(el)

      // localStorage data should win — restoreFromStorage sets field values
      expect(document.querySelector("[name='membership[location]']").value).toBe("Oakland, CA")
      // No approvals inferred from serverStep
      expect(controller.stepApprovals[1]).toBeUndefined()
    })

    it("shows green checkmark feedback for inferred approvals", async () => {
      const longText = "a".repeat(140)
      await startApp(buildFormHTML({
        serverStep: 3,
        checkedIssues: ["Housing"],
        fieldValues: {
          location: "SF",
          civic_issues: "Housing matters",
          grew_up: longText,
          civic_anger_story: longText,
          most_broken: longText,
          influential_leader: longText
        }
      }))

      // Civic issues feedback should be visible with green checkmark
      const civicStep = document.querySelectorAll("[data-membership-form-target='step']")[1]
      const civicFeedback = civicStep.querySelector(".step-feedback")
      expect(civicFeedback.classList.contains("hidden")).toBe(false)
      expect(civicFeedback.classList.contains("text-green-700")).toBe(true)
      expect(civicFeedback.textContent).toContain("\u2713")

      // Essay feedback should be visible with green checkmarks
      for (const name of ["grew_up", "civic_anger_story", "most_broken", "influential_leader"]) {
        const essayDiv = document.querySelector(`[data-evaluatable-step="${name}"]`)
        const feedback = essayDiv.querySelector(".step-feedback")
        expect(feedback.classList.contains("hidden")).toBe(false)
        expect(feedback.classList.contains("text-green-700")).toBe(true)
        expect(feedback.textContent).toContain("\u2713")
      }
    })

    it("persists inferred approvals to localStorage for subsequent loads", async () => {
      const el = await startApp(buildFormHTML({
        serverStep: 3,
        checkedIssues: ["Housing"],
        fieldValues: {
          location: "SF",
          civic_issues: "Housing matters",
          grew_up: "a".repeat(140),
          civic_anger_story: "a".repeat(140),
          most_broken: "a".repeat(140),
          influential_leader: "a".repeat(140)
        }
      }))

      const stored = getStoredData()
      expect(stored.evaluations).toBeDefined()
      expect(stored.evaluations.civic_issues.pass).toBe(true)
      expect(stored.evaluations.grew_up.pass).toBe(true)
      expect(stored.evaluations.civic_anger_story.pass).toBe(true)
      expect(stored.evaluations.most_broken.pass).toBe(true)
      expect(stored.evaluations.influential_leader.pass).toBe(true)
    })
  })

  describe("navigation state persistence", () => {
    it("prev() saves state to localStorage before going back", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Navigate to step 1
      controller.showStep(1)
      expect(controller.currentValue).toBe(1)

      // Fill in some data on step 1
      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "Housing matters to me"
      const cb = getCheckboxes("civic_issues_list")[0]
      cb.checked = true

      // Click prev (go back to step 0)
      controller.prev()

      // localStorage should have step 0 saved (the new step after going back)
      const stored = getStoredData()
      expect(stored).not.toBeNull()
      expect(stored.step).toBe(0)
      // Data from step 1 should still be saved
      expect(stored.civic_issues_text).toBe("Housing matters to me")
      expect(stored.civic_issues_checks).toContain("Housing")
    })

    it("next() saves state to localStorage before going forward", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Fill in location on step 0
      const locationInput = document.querySelector("[name='membership[location]']")
      locationInput.value = "123 Main St"

      // Mock validation passing (location is required)
      controller.stepApprovals[0] = true

      // Click next
      controller.next()

      const stored = getStoredData()
      expect(stored).not.toBeNull()
      expect(stored.step).toBe(1)
      expect(stored.location).toBe("123 Main St")
    })

    it("preserves state across simulated page reload with serverStep", async () => {
      // Session 1: user fills in step 1, navigates to step 2
      let el = await startApp(buildFormHTML())
      let controller = getController(el)
      controller.showStep(1)

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "I care deeply about housing affordability"
      const cb = getCheckboxes("civic_issues_list")[0]
      cb.checked = true

      // Navigate forward — this saves to localStorage
      controller.stepApprovals[1] = true
      controller.saveToStorage()
      controller.showStep(2)
      controller.saveToStorage()

      const storedBefore = getStoredData()
      expect(storedBefore.step).toBe(2)

      // Session 2: page reload with serverStep=1 (server is behind)
      application.stop()
      document.body.innerHTML = buildFormHTML({ serverStep: 1 })
      application = Application.start()
      application.register("membership-form", MembershipFormController)
      await tick()

      // Should restore from localStorage (step 2), not serverStep (1)
      const steps = document.querySelectorAll("[data-membership-form-target='step']")
      expect(steps[2].classList.contains("hidden")).toBe(false)

      // Data should be restored
      expect(getCheckedValues("civic_issues_list")).toContain("Housing")
      expect(document.querySelector("[name='membership[civic_issues]']").value).toBe("I care deeply about housing affordability")
    })

    it("prev() then reload restores the step the user was on", async () => {
      // Start at step 2 (essays) via localStorage
      const data = {
        step: 2,
        location: "123 Main St",
        civic_issues_text: "Housing thoughts",
        civic_issues_checks: ["Housing"],
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      let el = await startApp(buildFormHTML())
      let controller = getController(el)
      expect(controller.currentValue).toBe(2)

      // Go back to step 1
      controller.prev()
      expect(controller.currentValue).toBe(1)

      // Simulate page reload
      application.stop()
      document.body.innerHTML = buildFormHTML()
      application = Application.start()
      application.register("membership-form", MembershipFormController)
      await tick()

      // Should be on step 1 (where we went back to)
      const steps = document.querySelectorAll("[data-membership-form-target='step']")
      expect(steps[1].classList.contains("hidden")).toBe(false)
    })
  })

  describe("gatherFormData", () => {
    it("includes checked civic issues checkboxes", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      const checkboxes = getCheckboxes("civic_issues_list")
      checkboxes[0].checked = true  // Housing
      checkboxes[3].checked = true  // Pro-Technology

      const formData = controller.gatherFormData()
      const entries = formData.getAll("membership[civic_issues_list][]")
      expect(entries).toEqual(["Housing", "Pro-Technology"])
    })

    it("includes textarea text alongside checkbox values", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      const checkboxes = getCheckboxes("civic_issues_list")
      checkboxes[0].checked = true
      document.querySelector("[name='membership[civic_issues]']").value = "More about housing"

      const formData = controller.gatherFormData()
      expect(formData.getAll("membership[civic_issues_list][]")).toEqual(["Housing"])
      expect(formData.get("membership[civic_issues]")).toBe("More about housing")
    })

    it("does not include unchecked checkboxes", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      const formData = controller.gatherFormData()
      expect(formData.getAll("membership[civic_issues_list][]")).toEqual([])
    })
  })

  describe("checkbox change event triggers re-evaluation", () => {
    it("saves to localStorage when checkbox is toggled", async () => {
      await startApp(buildFormHTML())

      const checkbox = getCheckboxes("civic_issues_list")[0]
      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))

      // Wait for Stimulus action to fire
      await tick()

      const stored = getStoredData()
      expect(stored).not.toBeNull()
      expect(stored.civic_issues_checks).toContain("Housing")
    })

    it("removes from localStorage when checkbox is unchecked", async () => {
      const el = await startApp(buildFormHTML({ checkedIssues: ["Housing", "Transit"] }))
      const controller = getController(el)

      // Initial save with both checked
      controller.saveToStorage()
      expect(getStoredData().civic_issues_checks).toEqual(["Housing", "Transit"])

      // Uncheck Housing
      const checkboxes = getCheckboxes("civic_issues_list")
      const housingCb = Array.from(checkboxes).find(c => c.value === "Housing")
      housingCb.checked = false
      housingCb.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(getStoredData().civic_issues_checks).toEqual(["Transit"])
    })

    it("resets step approval when checkbox changes", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Pre-approve step 1
      controller.stepApprovals[1] = true
      controller.showStep(1)

      // Toggle a checkbox
      const checkbox = getCheckboxes("civic_issues_list")[0]
      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      // Approval should be reset
      expect(controller.stepApprovals[1]).toBe(false)
    })
  })

  describe("evaluation spinner", () => {
    it("shows 'Checking...' spinner during evaluation", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      const stepEl = document.querySelectorAll("[data-membership-form-target='step']")[1]
      const feedbackEl = stepEl.querySelector(".step-feedback")

      controller.showChecking(feedbackEl)

      expect(feedbackEl.classList.contains("hidden")).toBe(false)
      expect(feedbackEl.innerHTML).toContain("animate-spin")
      expect(feedbackEl.dataset.checking).toBe("true")
      expect(feedbackEl.classList.contains("text-hills")).toBe(true)
    })

    it("replaces spinner with result after evaluation", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      const stepEl = document.querySelectorAll("[data-membership-form-target='step']")[1]
      const feedbackEl = stepEl.querySelector(".step-feedback")

      // Show spinner
      controller.showChecking(feedbackEl)
      expect(feedbackEl.dataset.checking).toBe("true")

      // Show result
      controller.showFeedback(feedbackEl, { pass: true, comment: "Nice take on housing!" })
      expect(feedbackEl.dataset.checking).toBeUndefined()
      expect(feedbackEl.textContent).toBe("\u2713 Nice take on housing!")
      expect(feedbackEl.classList.contains("text-green-700")).toBe(true)
    })
  })

  describe("clearStorage", () => {
    it("removes localStorage data", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      controller.saveToStorage()
      expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull()

      controller.clearStorage()
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })
  })

  describe("round-trip: save then restore", () => {
    it("preserves checkbox state across save/restore cycle", async () => {
      // First session: check some boxes and save
      let el = await startApp(buildFormHTML())
      let controller = getController(el)

      const checkboxes = getCheckboxes("civic_issues_list")
      checkboxes[0].checked = true  // Housing
      checkboxes[4].checked = true  // Taxes
      document.querySelector("[name='membership[civic_issues]']").value = "My thoughts on housing"

      controller.saveToStorage()

      // Verify stored
      const stored = getStoredData()
      expect(stored.civic_issues_checks).toEqual(["Housing", "Taxes"])
      expect(stored.civic_issues_text).toBe("My thoughts on housing")

      // Tear down first session
      application.stop()

      // Second session: simulate page reload (no serverStep → uses localStorage)
      document.body.innerHTML = buildFormHTML()
      application = Application.start()
      application.register("membership-form", MembershipFormController)
      await tick()

      // Verify restored
      expect(getCheckedValues("civic_issues_list")).toEqual(["Housing", "Taxes"])
      expect(document.querySelector("[name='membership[civic_issues]']").value).toBe("My thoughts on housing")
    })
  })

  describe("evaluation caching", () => {
    it("saves step evaluation results to localStorage", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Simulate a passing evaluation for civic_issues (step index 1)
      controller.stepApprovals[1] = true
      controller.saveToStorage()

      const stored = getStoredData()
      expect(stored.evaluations).toBeDefined()
      expect(stored.evaluations.civic_issues).toEqual({ pass: true, question: null, comment: null })
    })

    it("saves essay evaluation results to localStorage", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      controller.essayApprovals["grew_up"] = true
      controller.essayApprovals["most_broken"] = false

      // Show feedback for the failed essay
      const brokenDiv = document.querySelector("[data-evaluatable-step='most_broken']")
      const feedbackEl = brokenDiv.querySelector(".step-feedback")
      feedbackEl.textContent = "Can you be more specific?"
      feedbackEl.classList.remove("hidden")

      controller.saveToStorage()

      const stored = getStoredData()
      expect(stored.evaluations.grew_up).toEqual({ pass: true, question: null, comment: null })
      expect(stored.evaluations.most_broken).toEqual({ pass: false, question: "Can you be more specific?", comment: null })
    })

    it("restores step approval state from cached evaluations", async () => {
      const data = {
        step: 1,
        location: "",
        civic_issues_text: "I care about housing",
        civic_issues_checks: ["Housing"],
        evaluations: {
          civic_issues: { pass: true, question: null }
        },
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // stepApprovals[1] should be restored (civic_issues is step index 1)
      expect(controller.stepApprovals[1]).toBe(true)
    })

    it("restores essay approval state from cached evaluations", async () => {
      const data = {
        step: 2,
        grew_up: "I grew up in SF",
        civic_anger_story: "Potholes",
        most_broken: "Transit",
        influential_leader: "Someone",
        evaluations: {
          grew_up: { pass: true, question: null },
          civic_anger_story: { pass: true, question: null },
          most_broken: { pass: true, question: null },
          influential_leader: { pass: true, question: null }
        },
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      expect(controller.essayApprovals["grew_up"]).toBe(true)
      expect(controller.essayApprovals["civic_anger_story"]).toBe(true)
      expect(controller.essayApprovals["most_broken"]).toBe(true)
      expect(controller.essayApprovals["influential_leader"]).toBe(true)
    })

    it("restores and displays feedback messages for failed evaluations", async () => {
      const data = {
        step: 1,
        civic_issues_text: "short",
        civic_issues_checks: [],
        evaluations: {
          civic_issues: { pass: false, question: "Tell us more about what matters to you" }
        },
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      // Feedback should be visible
      const stepEl = document.querySelectorAll("[data-membership-form-target='step']")[1]
      const feedbackEl = stepEl.querySelector(".step-feedback")
      expect(feedbackEl.classList.contains("hidden")).toBe(false)
      expect(feedbackEl.textContent).toBe("Tell us more about what matters to you")
    })

    it("restores essay feedback messages", async () => {
      const data = {
        step: 2,
        grew_up: "too short",
        evaluations: {
          grew_up: { pass: false, question: "Where exactly did you grow up?" }
        },
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      const essayDiv = document.querySelector("[data-evaluatable-step='grew_up']")
      const feedbackEl = essayDiv.querySelector(".step-feedback")
      expect(feedbackEl.classList.contains("hidden")).toBe(false)
      expect(feedbackEl.textContent).toBe("Where exactly did you grow up?")
    })

    it("shows personalized comment for passing evaluations", async () => {
      const data = {
        step: 1,
        civic_issues_text: "Lots of thoughts on housing policy",
        civic_issues_checks: ["Housing"],
        evaluations: {
          civic_issues: { pass: true, question: null, comment: "Great thoughts on housing!" }
        },
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      const stepEl = document.querySelectorAll("[data-membership-form-target='step']")[1]
      const feedbackEl = stepEl.querySelector(".step-feedback")
      expect(feedbackEl.classList.contains("hidden")).toBe(false)
      expect(feedbackEl.textContent).toBe("\u2713 Great thoughts on housing!")
      expect(feedbackEl.classList.contains("text-green-700")).toBe(true)
    })

    it("falls back to 'Looks good!' when no comment provided", async () => {
      const data = {
        step: 1,
        civic_issues_text: "Lots of thoughts on housing policy",
        civic_issues_checks: ["Housing"],
        evaluations: {
          civic_issues: { pass: true, question: null }
        },
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      const stepEl = document.querySelectorAll("[data-membership-form-target='step']")[1]
      const feedbackEl = stepEl.querySelector(".step-feedback")
      expect(feedbackEl.classList.contains("hidden")).toBe(false)
      expect(feedbackEl.textContent).toBe("\u2713 Looks good!")
      expect(feedbackEl.classList.contains("text-green-700")).toBe(true)
    })

    it("round-trips evaluation state across save and restore", async () => {
      // First session: set up evaluation state
      let el = await startApp(buildFormHTML())
      let controller = getController(el)

      // Simulate evaluations
      controller.stepApprovals[1] = true   // civic_issues passed
      controller.essayApprovals["grew_up"] = true
      controller.essayApprovals["most_broken"] = false

      // Show feedback for a failed essay
      const brokenDiv = document.querySelector("[data-evaluatable-step='most_broken']")
      const feedbackEl = brokenDiv.querySelector(".step-feedback")
      feedbackEl.textContent = "Can you be more specific?"
      feedbackEl.classList.remove("hidden")

      controller.saveToStorage()
      application.stop()

      // Second session
      document.body.innerHTML = buildFormHTML()
      application = Application.start()
      application.register("membership-form", MembershipFormController)
      await tick()

      el = document.querySelector("[data-controller='membership-form']")
      controller = getController(el)

      expect(controller.stepApprovals[1]).toBe(true)
      expect(controller.essayApprovals["grew_up"]).toBe(true)
      expect(controller.essayApprovals["most_broken"]).toBe(false)

      // Feedback should be visible again
      const restoredDiv = document.querySelector("[data-evaluatable-step='most_broken']")
      const restoredFeedback = restoredDiv.querySelector(".step-feedback")
      expect(restoredFeedback.classList.contains("hidden")).toBe(false)
      expect(restoredFeedback.textContent).toBe("Can you be more specific?")
    })
  })

  describe("autosize integration", () => {
    it("autosize module is importable and is a function", () => {
      // This test catches the import map / module resolution error that broke the browser.
      // If autosize can't be imported, this test fails immediately.
      expect(typeof autosize).toBe("function")
    })

    it("controller connects without errors when autosize is imported", async () => {
      // If the autosize import is broken, the controller won't connect and this fails
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      expect(controller).toBeTruthy()
      expect(controller.totalValue).toBe(5)
    })

    it("all textareas exist and are available after connect", async () => {
      await startApp(buildFormHTML())
      const textareas = document.querySelectorAll("textarea")
      // Should have essay textareas + civic issues textarea
      expect(textareas.length).toBeGreaterThanOrEqual(5)
    })

    it("autosize attaches to textareas after restore from localStorage", async () => {
      const data = {
        step: 0,
        location: "123 Main St",
        grew_up: "A long story about where I grew up that should trigger autosize to expand the textarea",
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Controller connected and restored data
      expect(controller).toBeTruthy()
      expect(controller.grewUpTarget.value).toBe(data.grew_up)
    })
  })

  describe("review step population", () => {
    it("populates review fields when navigating to last step", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Fill in form data
      document.querySelector("[name='membership[location]']").value = "San Francisco, CA"
      controller.grewUpTarget.value = "I grew up in the Bay Area"
      controller.civicAngerStoryTarget.value = "Potholes make me angry"
      controller.mostBrokenTarget.value = "The permitting system"
      controller.influentialLeaderTarget.value = "Someone great"

      // Navigate to review step (last step)
      controller.showStep(controller.totalValue - 1)
      await tick()

      expect(document.querySelector("[data-membership-form-target='reviewLocation']").textContent).toBe("San Francisco, CA")
      expect(document.querySelector("[data-membership-form-target='reviewGrewUp']").textContent).toBe("I grew up in the Bay Area")
      expect(document.querySelector("[data-membership-form-target='reviewCivicAngerStory']").textContent).toBe("Potholes make me angry")
      expect(document.querySelector("[data-membership-form-target='reviewMostBroken']").textContent).toBe("The permitting system")
      expect(document.querySelector("[data-membership-form-target='reviewInfluentialLeader']").textContent).toBe("Someone great")
    })

    it("shows 'Not provided' for empty fields in review", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      controller.showStep(controller.totalValue - 1)
      await tick()

      expect(document.querySelector("[data-membership-form-target='reviewLocation']").textContent).toBe("Not provided")
      expect(document.querySelector("[data-membership-form-target='reviewGrewUp']").textContent).toBe("Not provided")
    })

    it("populates review when restored to review step from localStorage", async () => {
      const data = {
        step: 4, // review step (last)
        location: "Oakland, CA",
        grew_up: "East Bay kid",
        civic_anger_story: "Traffic is terrible",
        most_broken: "Housing costs",
        influential_leader: "A local council member",
        civic_issues_text: "Housing and transit",
        civic_issues_checks: ["Housing"],
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      expect(document.querySelector("[data-membership-form-target='reviewLocation']").textContent).toBe("Oakland, CA")
      expect(document.querySelector("[data-membership-form-target='reviewGrewUp']").textContent).toBe("East Bay kid")
    })

    it("clamps out-of-bounds step index from old localStorage", async () => {
      const data = {
        step: 10, // way out of bounds
        location: "Somewhere",
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      // Should be clamped to last step
      expect(controller.currentValue).toBe(controller.totalValue - 1)
    })

    it("populates civic issues review with checked boxes and text", async () => {
      const el = await startApp(buildFormHTML({ checkedIssues: ["Housing", "Transit"] }))
      const controller = getController(el)

      document.querySelector("[name='membership[civic_issues]']").value = "Also care about parks"
      controller.showStep(controller.totalValue - 1)
      await tick()

      const reviewText = document.querySelector("[data-membership-form-target='reviewCivicIssues']").textContent
      expect(reviewText).toContain("Housing")
      expect(reviewText).toContain("Transit")
      expect(reviewText).toContain("Also care about parks")
    })
  })

  describe("simpleFormat", () => {
    it("wraps plain text in a <p> tag", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      expect(controller.simpleFormat("Hello world")).toBe("<p>Hello world</p>")
    })

    it("returns 'Not provided' for empty/blank text", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      expect(controller.simpleFormat("")).toBe("Not provided")
      expect(controller.simpleFormat(null)).toBe("Not provided")
      expect(controller.simpleFormat("   ")).toBe("Not provided")
    })

    it("converts double newlines to separate <p> tags", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat("First paragraph\n\nSecond paragraph")
      expect(result).toBe("<p>First paragraph</p><p>Second paragraph</p>")
    })

    it("converts single newlines to <br>", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat("Line one\nLine two")
      expect(result).toBe("<p>Line one<br>Line two</p>")
    })

    it("renders **bold** as <strong>", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat("This is **bold** text")
      expect(result).toBe("<p>This is <strong>bold</strong> text</p>")
    })

    it("renders *italic* as <em>", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat("This is *italic* text")
      expect(result).toBe("<p>This is <em>italic</em> text</p>")
    })

    it("renders bold and italic together", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat("**bold** and *italic*")
      expect(result).toBe("<p><strong>bold</strong> and <em>italic</em></p>")
    })

    it("escapes HTML to prevent XSS", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat('<script>alert("xss")</script>')
      expect(result).not.toContain("<script>")
      expect(result).toContain("&lt;script&gt;")
    })

    it("does not render images", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat('![alt](http://evil.com/img.png)')
      expect(result).not.toContain("<img")
      expect(result).toContain("![alt]")
    })

    it("does not render links", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const result = controller.simpleFormat('[click me](http://evil.com)')
      expect(result).not.toContain("<a")
      expect(result).toContain("[click me]")
    })

    it("handles complex multi-paragraph text with formatting", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      const text = "I grew up in **San Francisco**.\n\nThe *housing crisis* made me angry.\n\nWe need to do better."
      const result = controller.simpleFormat(text)
      expect(result).toBe(
        "<p>I grew up in <strong>San Francisco</strong>.</p>" +
        "<p>The <em>housing crisis</em> made me angry.</p>" +
        "<p>We need to do better.</p>"
      )
    })

    it("applies simpleFormat to essay review fields via innerHTML", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      controller.grewUpTarget.value = "First paragraph\n\nSecond paragraph"
      controller.showStep(controller.totalValue - 1)
      await tick()

      const reviewEl = document.querySelector("[data-membership-form-target='reviewGrewUp']")
      expect(reviewEl.innerHTML).toContain("<p>First paragraph</p>")
      expect(reviewEl.innerHTML).toContain("<p>Second paragraph</p>")
    })

    it("applies simpleFormat to civic issues review via innerHTML", async () => {
      const el = await startApp(buildFormHTML({ checkedIssues: ["Housing"] }))
      const controller = getController(el)

      document.querySelector("[name='membership[civic_issues]']").value = "Also parks"
      controller.showStep(controller.totalValue - 1)
      await tick()

      const reviewEl = document.querySelector("[data-membership-form-target='reviewCivicIssues']")
      expect(reviewEl.innerHTML).toContain("<p>")
      expect(reviewEl.textContent).toContain("Housing")
      expect(reviewEl.textContent).toContain("Also parks")
    })
  })

  describe("civic issues character count", () => {
    it("updates char count when typing in civic issues textarea", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "I care about housing policy"
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      await tick()

      const counter = document.querySelector("[data-membership-form-target='civicIssuesCount']")
      expect(counter.textContent).toContain("27")
      expect(counter.textContent).toMatch(/80 character/)
    })

    it("turns green when civic issues text reaches 80 chars", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "a".repeat(80)
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      await tick()

      const counter = document.querySelector("[data-membership-form-target='civicIssuesCount']")
      expect(counter.textContent).toContain("80")
      expect(counter.textContent).toContain("characters")
      expect(counter.classList.contains("text-green-700")).toBe(true)
      expect(counter.classList.contains("text-hills")).toBe(false)
    })

    it("stays default color when civic issues text is under 80 chars", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "Short text"
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      await tick()

      const counter = document.querySelector("[data-membership-form-target='civicIssuesCount']")
      expect(counter.classList.contains("text-green-700")).toBe(false)
    })

    it("restores civic issues char count from localStorage", async () => {
      const civicText = "I really care about housing affordability and transit improvements in the Bay Area region"
      const data = {
        step: 1,
        civic_issues_text: civicText,
        civic_issues_checks: ["Housing"],
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML())

      const counter = document.querySelector("[data-membership-form-target='civicIssuesCount']")
      expect(counter.textContent).toContain(`${civicText.length}`)
      expect(counter.textContent).toContain("characters")
      expect(counter.classList.contains("text-green-700")).toBe(true)
    })

    it("restores civic issues char count from serverStep", async () => {
      await startApp(buildFormHTML({
        serverStep: 2,
        checkedIssues: ["Housing"],
        fieldValues: {
          location: "SF",
          civic_issues: "I care deeply about housing policy and making the Bay Area more affordable for families"
        }
      }))

      const counter = document.querySelector("[data-membership-form-target='civicIssuesCount']")
      const expectedLen = "I care deeply about housing policy and making the Bay Area more affordable for families".length
      expect(counter.textContent).toContain(`${expectedLen}`)
      expect(counter.textContent).toContain("characters")
      expect(counter.classList.contains("text-green-700")).toBe(true)
    })
  })

  describe("civic issues checkbox validation", () => {
    it("requires at least one checkbox to be checked on civic issues step", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      // Pre-approve the step eval so next() reaches validateCurrentStep
      controller.stepApprovals[1] = true

      // Fill textarea but don't check any boxes
      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "a".repeat(100)

      const result = controller.validateCurrentStep()
      expect(result).toBe(false)
    })

    it("passes validation when at least one checkbox is checked", async () => {
      const el = await startApp(buildFormHTML({ checkedIssues: ["Housing"] }))
      const controller = getController(el)
      controller.showStep(1)

      controller.stepApprovals[1] = true

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "a".repeat(100)

      const result = controller.validateCurrentStep()
      expect(result).toBe(true)
    })

    it("shows tooltip when no checkbox is checked and user tries to proceed", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      controller.stepApprovals[1] = true

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      textarea.value = "a".repeat(100)

      controller.validateCurrentStep()

      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()
      expect(tooltip.textContent).toContain("at least one civic issue")
    })

    it("shows personalization message when checkbox selected but textarea empty", async () => {
      const el = await startApp(buildFormHTML({ checkedIssues: ["Housing"] }))
      const controller = getController(el)
      controller.showStep(1)

      // Don't fill in the textarea
      await controller.next()

      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()
      expect(tooltip.textContent).toContain("personalize your experience")
      expect(tooltip.textContent).toContain("members who care about the same things")
    })

    it("shows combined message when no checkbox and no text", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      await controller.next()

      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()
      expect(tooltip.textContent).toContain("Select at least one issue")
      expect(tooltip.textContent).toContain("why it matters")
    })

    it("focuses textarea when clicking Continue with empty text", async () => {
      const el = await startApp(buildFormHTML({ checkedIssues: ["Housing"] }))
      const controller = getController(el)
      controller.showStep(1)

      const textarea = document.querySelector("[name='membership[civic_issues]']")
      const focusSpy = vi.spyOn(textarea, "focus")

      await controller.next()
      expect(focusSpy).toHaveBeenCalled()
    })
  })

  describe("getFailureMessage", () => {
    it("names specific essays that are too short", async () => {
      const el = await startApp(buildFormHTML({ fieldValues: { grew_up: "short" } }))
      const controller = getController(el)
      controller.showStep(2)

      const message = controller.getFailureMessage()
      expect(message).toContain("Still needs work:")
      expect(message).toContain("Where you're from (5/80 chars)")
      expect(message).toContain("Anger story")
      expect(message).toContain("Most broken thing")
      expect(message).toContain("Influential leader")
    })

    it("shows 'add more detail' for essays over 80 chars but not approved", async () => {
      const longText = "A".repeat(100)
      const el = await startApp(buildFormHTML({ fieldValues: {
        grew_up: longText, civic_anger_story: longText,
        most_broken: longText, influential_leader: longText
      }}))
      const controller = getController(el)
      controller.showStep(2)
      // No essays approved
      const message = controller.getFailureMessage()
      expect(message).toContain("Where you're from \u2014 add more detail")
    })

    it("excludes approved essays from failure message", async () => {
      const longText = "A".repeat(100)
      const el = await startApp(buildFormHTML({ fieldValues: {
        grew_up: longText, civic_anger_story: longText,
        most_broken: longText, influential_leader: longText
      }}))
      const controller = getController(el)
      controller.showStep(2)
      controller.essayApprovals["grew_up"] = true
      controller.essayApprovals["civic_anger_story"] = true
      controller.essayApprovals["most_broken"] = true

      const message = controller.getFailureMessage()
      expect(message).not.toContain("Where you're from")
      expect(message).not.toContain("Anger story")
      expect(message).not.toContain("Most broken thing")
      expect(message).toContain("Influential leader")
    })

    it("returns finishing message when all essays are actually approved", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)
      controller.essayApprovals = { grew_up: true, civic_anger_story: true, most_broken: true, influential_leader: true }

      const message = controller.getFailureMessage()
      expect(message).toContain("Finishing review")
    })

    it("returns static civic message on civic step", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      const message = controller.getFailureMessage()
      expect(message).toBe("Please add a bit more detail.")
    })
  })

  describe("continue tooltip speech bubble", () => {
    it("renders as a speech bubble with triangle pointer", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)

      controller.showContinueTooltip("Test message")

      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()
      expect(tooltip.textContent).toContain("Test message")
      // Has triangle pointer
      expect(tooltip.innerHTML).toContain("border-b-bridge")
    })

    it("persists until dismissed with X (no auto-fade)", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      vi.useFakeTimers()
      controller.showContinueTooltip("Persistent message")

      // Advance past old 10s timer — tooltip should still exist
      vi.advanceTimersByTime(15000)
      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()

      vi.useRealTimers()
    })

    it("is dismissed when X is clicked", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)

      controller.showContinueTooltip("Dismissable message")
      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()

      controller.dismissTooltip()
      // After fade animation
      await new Promise(r => setTimeout(r, 350))
      expect(document.querySelector(".continue-tooltip")).toBeNull()
    })
  })

  describe("full name field (step 0)", () => {
    it("saves full_name to localStorage when present", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true }))
      const controller = getController(el)

      document.querySelector("[name='user[name]']").value = "Jane Doe"
      controller.saveToStorage()

      const stored = getStoredData()
      expect(stored.full_name).toBe("Jane Doe")
    })

    it("restores full_name from localStorage", async () => {
      const data = {
        step: 0,
        full_name: "Jane Doe",
        location: "SF",
        saved_at: Date.now()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))

      await startApp(buildFormHTML({ showNameField: true }))

      expect(document.querySelector("[name='user[name]']").value).toBe("Jane Doe")
    })

    it("includes user[name] in gatherFormData", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true }))
      const controller = getController(el)

      document.querySelector("[name='user[name]']").value = "Jane Doe"
      const formData = controller.gatherFormData()

      expect(formData.get("user[name]")).toBe("Jane Doe")
    })

    it("does not include user[name] when field is absent", async () => {
      const el = await startApp(buildFormHTML({ showNameField: false }))
      const controller = getController(el)

      const formData = controller.gatherFormData()
      expect(formData.get("user[name]")).toBeNull()
    })

    it("populates review with full name", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true }))
      const controller = getController(el)

      document.querySelector("[name='user[name]']").value = "Jane Doe"
      controller.showStep(controller.totalValue - 1)
      await tick()

      expect(document.querySelector("[data-membership-form-target='reviewFullName']").textContent).toBe("Jane Doe")
    })

    it("shows empty review name when field is absent", async () => {
      const el = await startApp(buildFormHTML({ showNameField: false }))
      const controller = getController(el)

      controller.showStep(controller.totalValue - 1)
      await tick()

      expect(document.querySelector("[data-membership-form-target='reviewFullName']").textContent).toBe("")
    })

    it("validates full_name as required field", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true }))
      const controller = getController(el)

      // Name field is empty and required
      const result = controller.validateCurrentStep()
      expect(result).toBe(false)

      // Fill it in
      document.querySelector("[name='user[name]']").value = "Jane Doe"
      document.querySelector("[name='membership[location]']").value = "SF"
      const result2 = controller.validateCurrentStep()
      expect(result2).toBe(true)
    })
  })

  describe("TOS checkbox behavior", () => {
    it("shows nav TOS on step 1+ and hides on step 0", async () => {
      const el = await startApp(buildFormHTML({ showTos: true }))
      const controller = getController(el)
      const navTos = el.querySelector("[data-membership-form-target='navTos']")

      // Step 0: nav TOS hidden (step 0 has its own)
      expect(navTos.classList.contains("hidden")).toBe(true)

      // Move to step 1: nav TOS visible
      controller.showStep(1)
      expect(navTos.classList.contains("hidden")).toBe(false)

      // Move back to step 0: nav TOS hidden again
      controller.showStep(0)
      expect(navTos.classList.contains("hidden")).toBe(true)
    })

    it("nav TOS stays visible after checking, hides on next step transition", async () => {
      const el = await startApp(buildFormHTML({ showTos: true }))
      const controller = getController(el)
      const navTos = el.querySelector("[data-membership-form-target='navTos']")
      const navCheckbox = navTos.querySelector("input[name='accept_tos']")

      // Move to step 1
      controller.showStep(1)
      expect(navTos.classList.contains("hidden")).toBe(false)

      // Check the nav TOS checkbox and trigger save — should NOT hide yet
      navCheckbox.checked = true
      controller.saveToStorage()
      expect(navTos.classList.contains("hidden")).toBe(false)

      // Move to step 2: NOW nav TOS hides (accepted + step transition)
      controller.showStep(2)
      expect(navTos.classList.contains("hidden")).toBe(true)

      // Move to step 3: still hidden
      controller.showStep(3)
      expect(navTos.classList.contains("hidden")).toBe(true)
    })

    it("includes accept_tos in server save when nav checkbox is checked", async () => {
      const el = await startApp(buildFormHTML({ showTos: true }))
      const controller = getController(el)

      // Move to step 1 and check nav TOS
      controller.showStep(1)
      const navCheckbox = el.querySelector("[data-membership-form-target='navTos'] input[name='accept_tos']")
      navCheckbox.checked = true

      // Call gatherFormData directly to test data collection (avoids debounce)
      const formData = controller.gatherFormData()
      expect(formData.get("accept_tos")).toBe("1")
    })

    it("includes accept_tos in server save when step 0 checkbox is checked", async () => {
      const el = await startApp(buildFormHTML({ showTos: true }))
      const controller = getController(el)

      // Check step 0 TOS
      const step0Checkbox = el.querySelector("[data-membership-form-target='tosCheckbox']")
      step0Checkbox.checked = true

      const formData = controller.gatherFormData()
      expect(formData.get("accept_tos")).toBe("1")
    })

    it("does not include accept_tos when no checkbox is checked", async () => {
      const el = await startApp(buildFormHTML({ showTos: true }))
      const controller = getController(el)

      const formData = controller.gatherFormData()
      expect(formData.get("accept_tos")).toBeNull()
    })
  })

  describe("step count without referral", () => {
    it("has exactly 5 steps (location, civic, essays, social, review)", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      expect(controller.totalValue).toBe(5)
    })

    it("does not include referral_source in saved data", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.saveToStorage()

      const data = getStoredData()
      expect(data).not.toHaveProperty("referral_source")
    })
  })

  describe("btn-blocked class on Continue button", () => {
    it("adds btn-blocked when essay step is blocked", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)

      const btn = document.querySelector("[data-membership-form-target='nextButton']")
      expect(btn.classList.contains("btn-blocked")).toBe(true)
    })

    it("removes btn-blocked when all essays are approved", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)
      controller.essayApprovals = { grew_up: true, civic_anger_story: true, most_broken: true, influential_leader: true }
      controller.updateContinueState()

      const btn = document.querySelector("[data-membership-form-target='nextButton']")
      expect(btn.classList.contains("btn-blocked")).toBe(false)
    })

    it("adds btn-blocked when civic step is not approved", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      const btn = document.querySelector("[data-membership-form-target='nextButton']")
      expect(btn.classList.contains("btn-blocked")).toBe(true)
    })

    it("does not use opacity-50 (uses btn-blocked instead)", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)

      const btn = document.querySelector("[data-membership-form-target='nextButton']")
      expect(btn.classList.contains("opacity-50")).toBe(false)
      expect(btn.classList.contains("btn-blocked")).toBe(true)
    })
  })

  describe("essay progress status", () => {
    it("shows 'X of 4 reviewed' on essay step when some approved", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)
      controller.essayApprovals["grew_up"] = true
      controller.essayApprovals["civic_anger_story"] = true
      controller.updateContinueState()

      const status = document.querySelector(".eval-status")
      expect(status).not.toBeNull()
      expect(status.textContent).toContain("2 of 4 reviewed")
    })

    it("shows 'Reviewing...' when evaluations are in-flight", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)
      // Simulate in-flight evaluation
      controller.evaluationPromises["grew_up"] = new Promise(() => {})
      controller.updateContinueState()

      const status = document.querySelector(".eval-status")
      expect(status).not.toBeNull()
      expect(status.textContent).toContain("Reviewing your answers")
    })

    it("removes status when all essays are approved", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)

      // First show status
      controller.essayApprovals["grew_up"] = true
      controller.updateContinueState()
      expect(document.querySelector(".eval-status")).not.toBeNull()

      // Approve all
      controller.essayApprovals = { grew_up: true, civic_anger_story: true, most_broken: true, influential_leader: true }
      controller.updateContinueState()
      expect(document.querySelector(".eval-status")).toBeNull()
    })

    it("is hidden on non-essay steps", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(1)

      expect(document.querySelector(".eval-status")).toBeNull()
    })

    it("shows status with 0 of 4 when no essays are approved", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)
      controller.updateContinueState()

      const status = document.querySelector(".eval-status")
      expect(status).not.toBeNull()
      expect(status.textContent).toContain("0 of 4 reviewed")
    })
  })

  describe("scroll to first problem essay", () => {
    it("calls scrollIntoView on the first unapproved essay", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)
      controller.essayApprovals["grew_up"] = true

      // Mock scrollIntoView on the second essay's container
      const angerDiv = document.querySelector("[data-evaluatable-step='civic_anger_story']")
      angerDiv.scrollIntoView = vi.fn()

      controller.scrollToFirstProblemEssay()
      expect(angerDiv.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" })
    })

    it("adds ring highlight to the problem textarea", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)

      const grewUpDiv = document.querySelector("[data-evaluatable-step='grew_up']")
      grewUpDiv.scrollIntoView = vi.fn()

      vi.useFakeTimers()
      controller.scrollToFirstProblemEssay()
      const textarea = grewUpDiv.querySelector("textarea")
      expect(textarea.classList.contains("ring-2")).toBe(true)

      // Ring removed after 2s
      vi.advanceTimersByTime(2100)
      expect(textarea.classList.contains("ring-2")).toBe(false)

      vi.useRealTimers()
    })

    it("adds hint-attention to the hint text and persists until typing", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(2)

      const grewUpDiv = document.querySelector("[data-evaluatable-step='grew_up']")
      grewUpDiv.scrollIntoView = vi.fn()

      controller.scrollToFirstProblemEssay()
      const hint = grewUpDiv.querySelector("p")
      expect(hint.classList.contains("hint-attention")).toBe(true)

      // Still there after animation finishes (persists)
      hint.dispatchEvent(new Event("animationend"))
      expect(hint.classList.contains("hint-attention")).toBe(true)

      // Cleared when user starts typing
      const textarea = grewUpDiv.querySelector("textarea")
      textarea.value = "typing something"
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      expect(hint.classList.contains("hint-attention")).toBe(false)
    })
  })

  describe("validateAndSubmit (submit-time validation)", () => {
    it("prevents submit and jumps to step 0 when name is missing", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true }))
      const controller = getController(el)
      // Restore to review step with empty name
      controller.showStep(4)

      const locationField = document.querySelector("[name='membership[location]']")
      locationField.value = "123 Main St, SF"

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(controller.currentValue).toBe(0)
      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()
      expect(tooltip.textContent).toContain("your name")
    })

    it("prevents submit and jumps to step 0 when location is missing", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(4)

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(controller.currentValue).toBe(0)
      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip).not.toBeNull()
      expect(tooltip.textContent).toContain("your address")
    })

    it("adds ring highlight to the missing field", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(4)

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      const locationField = document.querySelector("[name='membership[location]']")
      expect(locationField.classList.contains("ring-2")).toBe(true)
    })

    it("clears storage and allows submit when all fields are filled", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(4)

      const locationField = document.querySelector("[name='membership[location]']")
      locationField.value = "123 Main St, SF"
      controller.saveToStorage()

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it("prevents submit when TOS not accepted", async () => {
      const el = await startApp(buildFormHTML({ showTos: true }))
      const controller = getController(el)
      controller.showStep(4)

      const locationField = document.querySelector("[name='membership[location]']")
      locationField.value = "123 Main St, SF"

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(controller.currentValue).toBe(0)
      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip.textContent).toContain("Terms of Service")
    })

    it("allows submit when TOS is accepted", async () => {
      const el = await startApp(buildFormHTML({ showTos: true }))
      const controller = getController(el)
      controller.showStep(4)

      const locationField = document.querySelector("[name='membership[location]']")
      locationField.value = "123 Main St, SF"
      // Check both TOS checkboxes (step 0 + nav)
      document.querySelectorAll("[name='accept_tos']").forEach(cb => { cb.checked = true })

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).not.toHaveBeenCalled()
    })

    it("prioritizes name over location when both are missing", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true }))
      const controller = getController(el)
      controller.showStep(4)
      // Both name and location empty

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip.textContent).toContain("your name")
      expect(tooltip.textContent).not.toContain("your address")
    })

    it("treats whitespace-only name as missing", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true }))
      const controller = getController(el)
      controller.showStep(4)

      document.querySelector("[name='user[name]']").value = "   "
      document.querySelector("[name='membership[location]']").value = "123 Main St"

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(tooltip()).toContain("your name")
      function tooltip() { return document.querySelector(".continue-tooltip")?.textContent }
    })

    it("treats whitespace-only location as missing", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(4)

      document.querySelector("[name='membership[location]']").value = "  \t  "

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      const tooltip = document.querySelector(".continue-tooltip")
      expect(tooltip.textContent).toContain("your address")
    })

    it("focuses the missing field", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(4)

      const locationField = document.querySelector("[name='membership[location]']")
      const focusSpy = vi.spyOn(locationField, "focus")

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(focusSpy).toHaveBeenCalled()
    })

    it("skips name check when name field is not rendered", async () => {
      // showNameField: false means user already has a name in DB
      const el = await startApp(buildFormHTML({ showNameField: false }))
      const controller = getController(el)
      controller.showStep(4)

      document.querySelector("[name='membership[location]']").value = "123 Main St, SF"

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).not.toHaveBeenCalled()
    })

    it("ring highlight clears after 2 seconds", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      controller.showStep(4)

      vi.useFakeTimers()
      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      const locationField = document.querySelector("[name='membership[location]']")
      expect(locationField.classList.contains("ring-2")).toBe(true)

      vi.advanceTimersByTime(2100)
      expect(locationField.classList.contains("ring-2")).toBe(false)

      vi.useRealTimers()
    })

    it("works when called from any step, not just review", async () => {
      const el = await startApp(buildFormHTML())
      const controller = getController(el)
      // On step 2 (essays), simulate a direct form submit
      controller.showStep(2)

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(controller.currentValue).toBe(0)
    })
  })

  describe("name gate in validateAndSubmit", () => {
    it("blocks submit when name gate warning showing without confirmation", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true, fieldValues: { full_name: "Test User" } }))
      const controller = getController(el)
      controller.showStep(4)

      // Fill location so it passes that check
      document.querySelector("[name='membership[location]']").value = "123 Main St, SF"

      // Simulate a name gate warning element in the DOM (unchecked)
      const nameContainer = document.querySelector("[data-membership-form-target='nameContainer']")
      const warning = document.createElement("div")
      warning.setAttribute("data-name-gate-warning", "true")
      warning.innerHTML = '<input type="checkbox" class="name-gate-confirm">'
      nameContainer.appendChild(warning)

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(controller.currentValue).toBe(0)
    })

    it("allows submit when name gate warning confirmed", async () => {
      const el = await startApp(buildFormHTML({ showNameField: true, fieldValues: { full_name: "Test User" } }))
      const controller = getController(el)
      controller.showStep(4)

      document.querySelector("[name='membership[location]']").value = "123 Main St, SF"

      // Simulate a confirmed name gate warning
      const nameContainer = document.querySelector("[data-membership-form-target='nameContainer']")
      const warning = document.createElement("div")
      warning.setAttribute("data-name-gate-warning", "true")
      warning.innerHTML = '<input type="checkbox" class="name-gate-confirm" checked>'
      nameContainer.appendChild(warning)
      controller.nameGateConfirmed = true
      controller.nameGateValidatedValue = "Test User"

      const event = { preventDefault: vi.fn() }
      controller.validateAndSubmit(event)

      // Should NOT prevent default (allows submit to proceed)
      expect(event.preventDefault).not.toHaveBeenCalled()
    })

    it("disables submit button during async name validation", async () => {
      // Make validateName return a pending promise we control
      let resolveValidation
      validateName.mockImplementationOnce(() => new Promise(r => { resolveValidation = r }))

      const el = await startApp(buildFormHTML({ showNameField: true, fieldValues: { full_name: "Test User" } }))
      const controller = getController(el)
      controller.showStep(4)

      document.querySelector("[name='membership[location]']").value = "123 Main St, SF"

      const submitBtn = document.querySelector("[data-membership-form-target='submitButton']")
      const event = { preventDefault: vi.fn() }
      const submitPromise = controller.validateAndSubmit(event)

      // Button should be disabled while validating
      expect(submitBtn.disabled).toBe(true)
      expect(submitBtn.textContent).toBe("Checking...")

      // Resolve with invalid to trigger re-enable
      resolveValidation({ valid: false, reason: "suspicious_name", message: "Please confirm" })
      await submitPromise

      expect(submitBtn.disabled).toBe(false)
    })

    it("sets nameFlagged hidden field on confirm", async () => {
      validateName.mockImplementationOnce(() => Promise.resolve({ valid: false, reason: "suspicious_name", message: "Please confirm" }))

      const el = await startApp(buildFormHTML({ showNameField: true, fieldValues: { full_name: "Test User" } }))
      const controller = getController(el)
      controller.showStep(4)

      document.querySelector("[name='membership[location]']").value = "123 Main St, SF"

      const event = { preventDefault: vi.fn() }
      await controller.validateAndSubmit(event)

      // renderNameWarning should have been called with onConfirm callback
      expect(renderNameWarning).toHaveBeenCalled()
      const onConfirmCallback = renderNameWarning.mock.calls[0][2].onConfirm
      onConfirmCallback()

      const hiddenField = document.querySelector("[name='name_flagged']")
      expect(hiddenField.value).toBe("1")
      expect(controller.nameGateConfirmed).toBe(true)
    })
  })

  describe("toggleElectedOfficial", () => {
    afterEach(() => {
      resetStore()
      document.body.innerHTML = ""
      if (application) application.stop()
    })

    it("shows office input when checkbox is checked", async () => {
      const el = await startApp(buildFormHTML())
      const checkbox = document.querySelector("[data-membership-form-target='electedOfficialCheckbox']")
      const details = document.querySelector("[data-membership-form-target='electedOfficialDetails']")

      expect(details.classList.contains("hidden")).toBe(true)

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.classList.contains("hidden")).toBe(false)
      const officeInput = details.querySelector("[name='elected_official_office']")
      expect(officeInput.required).toBe(true)
    })

    it("hides and clears fields when checkbox is unchecked", async () => {
      const el = await startApp(buildFormHTML({ fieldValues: { elected_official: true, elected_official_office: "Mayor", elected_official_jurisdiction: "SF" } }))
      const checkbox = document.querySelector("[data-membership-form-target='electedOfficialCheckbox']")
      const details = document.querySelector("[data-membership-form-target='electedOfficialDetails']")
      const officeInput = details.querySelector("[name='elected_official_office']")

      expect(details.classList.contains("hidden")).toBe(false)
      expect(officeInput.value).toBe("Mayor")

      checkbox.checked = false
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.classList.contains("hidden")).toBe(true)
      expect(officeInput.required).toBe(false)
      expect(officeInput.value).toBe("")
      expect(details.querySelector("[name='elected_official_jurisdiction']").value).toBe("")
    })

    it("re-shows fields when checkbox is toggled back on", async () => {
      const el = await startApp(buildFormHTML())
      const checkbox = document.querySelector("[data-membership-form-target='electedOfficialCheckbox']")
      const details = document.querySelector("[data-membership-form-target='electedOfficialDetails']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()
      expect(details.classList.contains("hidden")).toBe(false)

      checkbox.checked = false
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()
      expect(details.classList.contains("hidden")).toBe(true)

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()
      expect(details.classList.contains("hidden")).toBe(false)
      expect(details.querySelector("[name='elected_official_office']").required).toBe(true)
    })
  })

  describe("togglePress", () => {
    afterEach(() => {
      resetStore()
      document.body.innerHTML = ""
      if (application) application.stop()
    })

    it("shows outlet input when checkbox is checked", async () => {
      const el = await startApp(buildFormHTML())
      const checkbox = document.querySelector("[data-membership-form-target='pressCheckbox']")
      const details = document.querySelector("[data-membership-form-target='pressDetails']")

      expect(details.classList.contains("hidden")).toBe(true)

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.classList.contains("hidden")).toBe(false)
      const outletInput = details.querySelector("[name='press_outlet']")
      expect(outletInput.required).toBe(true)
    })

    it("hides and clears fields when checkbox is unchecked", async () => {
      const el = await startApp(buildFormHTML({ fieldValues: { member_of_press: true, press_outlet: "KQED", press_role: "Reporter" } }))
      const checkbox = document.querySelector("[data-membership-form-target='pressCheckbox']")
      const details = document.querySelector("[data-membership-form-target='pressDetails']")
      const outletInput = details.querySelector("[name='press_outlet']")

      expect(details.classList.contains("hidden")).toBe(false)
      expect(outletInput.value).toBe("KQED")

      checkbox.checked = false
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.classList.contains("hidden")).toBe(true)
      expect(outletInput.required).toBe(false)
      expect(outletInput.value).toBe("")
      expect(details.querySelector("[name='press_role']").value).toBe("")
    })
  })
})
