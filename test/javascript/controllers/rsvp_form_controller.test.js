import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import RsvpFormController from "controllers/rsvp_form_controller"

let application

function buildHTML({ dob = "", eventDate = "2026-06-15", elected = false, press = false } = {}) {
  return `
    <div data-controller="rsvp-form" data-rsvp-form-event-date-value="${eventDate}">
      <input type="date" data-rsvp-form-target="dobInput" value="${dob}"
        data-action="change->rsvp-form#validate input->rsvp-form#validate">

      <input type="hidden" name="elected_official" value="0" data-rsvp-form-target="electedHidden">
      <input type="checkbox" name="elected_official" value="1"
        ${elected ? "checked" : ""}
        data-rsvp-form-target="electedCheckbox"
        data-action="change->rsvp-form#toggleElectedOfficial">
      <div data-rsvp-form-target="electedDetails" style="${elected ? "" : "display: none;"}">
        <input type="text" name="elected_official_office" data-rsvp-form-target="electedOffice"
          data-action="input->rsvp-form#validate">
        <input type="text" name="elected_official_jurisdiction">
      </div>

      <input type="hidden" name="member_of_press" value="0" data-rsvp-form-target="pressHidden">
      <input type="checkbox" name="member_of_press" value="1"
        ${press ? "checked" : ""}
        data-rsvp-form-target="pressCheckbox"
        data-action="change->rsvp-form#togglePress">
      <div data-rsvp-form-target="pressDetails" style="${press ? "" : "display: none;"}">
        <input type="text" name="press_outlet" data-rsvp-form-target="pressOutlet"
          data-action="input->rsvp-form#validate">
        <input type="text" name="press_role">
      </div>

      <button type="submit" data-rsvp-form-target="yesButton" disabled style="opacity: 0.5;">
        Yes, I'll be there
      </button>
    </div>
  `
}

const tick = () => new Promise(r => setTimeout(r, 0))

async function startApp(html) {
  document.body.innerHTML = html
  application = Application.start()
  application.register("rsvp-form", RsvpFormController)
  await tick()
  return document.querySelector("[data-controller='rsvp-form']")
}

describe("RsvpFormController", () => {
  afterEach(() => {
    document.body.innerHTML = ""
    if (application) application.stop()
  })

  describe("age validation", () => {
    it("disables submit when no DOB entered", async () => {
      await startApp(buildHTML())
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")
      expect(btn.disabled).toBe(true)
    })

    it("enables submit when user is 21+", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")
      expect(btn.disabled).toBe(false)
      expect(btn.style.opacity).toBe("1")
    })

    it("disables submit when user is under 21", async () => {
      await startApp(buildHTML({ dob: "2010-01-01" }))
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")
      expect(btn.disabled).toBe(true)
      expect(btn.style.opacity).toBe("0.5")
    })

    it("re-validates on DOB change", async () => {
      await startApp(buildHTML())
      const dob = document.querySelector("[data-rsvp-form-target='dobInput']")
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")

      dob.value = "2000-01-01"
      dob.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()
      expect(btn.disabled).toBe(false)

      dob.value = "2010-01-01"
      dob.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()
      expect(btn.disabled).toBe(true)
    })
  })

  describe("elected official toggle", () => {
    it("shows details when checked", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const checkbox = document.querySelector("[data-rsvp-form-target='electedCheckbox']")
      const details = document.querySelector("[data-rsvp-form-target='electedDetails']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.style.display).toBe("")
    })

    it("hides details and clears fields when unchecked", async () => {
      await startApp(buildHTML({ dob: "2000-01-01", elected: true }))
      const checkbox = document.querySelector("[data-rsvp-form-target='electedCheckbox']")
      const details = document.querySelector("[data-rsvp-form-target='electedDetails']")
      const office = document.querySelector("[name='elected_official_office']")
      const juris = document.querySelector("[name='elected_official_jurisdiction']")

      office.value = "Mayor"
      juris.value = "SF"

      checkbox.checked = false
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.style.display).toBe("none")
      expect(office.value).toBe("")
      expect(juris.value).toBe("")
    })

    it("disables hidden field when checkbox is checked", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const checkbox = document.querySelector("[data-rsvp-form-target='electedCheckbox']")
      const hidden = document.querySelector("[data-rsvp-form-target='electedHidden']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(hidden.disabled).toBe(true)
    })

    it("blocks submit when elected checked but office empty", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const checkbox = document.querySelector("[data-rsvp-form-target='electedCheckbox']")
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(btn.disabled).toBe(true)
    })

    it("allows submit when elected checked and office filled", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const checkbox = document.querySelector("[data-rsvp-form-target='electedCheckbox']")
      const office = document.querySelector("[data-rsvp-form-target='electedOffice']")
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      office.value = "Supervisor"
      office.dispatchEvent(new Event("input", { bubbles: true }))
      await tick()

      expect(btn.disabled).toBe(false)
    })
  })

  describe("press toggle", () => {
    it("shows details when checked", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const checkbox = document.querySelector("[data-rsvp-form-target='pressCheckbox']")
      const details = document.querySelector("[data-rsvp-form-target='pressDetails']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.style.display).toBe("")
    })

    it("hides details and clears fields when unchecked", async () => {
      await startApp(buildHTML({ dob: "2000-01-01", press: true }))
      const checkbox = document.querySelector("[data-rsvp-form-target='pressCheckbox']")
      const details = document.querySelector("[data-rsvp-form-target='pressDetails']")
      const outlet = document.querySelector("[name='press_outlet']")
      const role = document.querySelector("[name='press_role']")

      outlet.value = "KQED"
      role.value = "Reporter"

      checkbox.checked = false
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(details.style.display).toBe("none")
      expect(outlet.value).toBe("")
      expect(role.value).toBe("")
    })

    it("blocks submit when press checked but outlet empty", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const checkbox = document.querySelector("[data-rsvp-form-target='pressCheckbox']")
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(btn.disabled).toBe(true)
    })

    it("allows submit when press checked and outlet filled", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const checkbox = document.querySelector("[data-rsvp-form-target='pressCheckbox']")
      const outlet = document.querySelector("[data-rsvp-form-target='pressOutlet']")
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")

      checkbox.checked = true
      checkbox.dispatchEvent(new Event("change", { bubbles: true }))
      outlet.value = "SF Chronicle"
      outlet.dispatchEvent(new Event("input", { bubbles: true }))
      await tick()

      expect(btn.disabled).toBe(false)
    })
  })

  describe("combined validation", () => {
    it("blocks submit when both roles checked but fields empty", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const elected = document.querySelector("[data-rsvp-form-target='electedCheckbox']")
      const press = document.querySelector("[data-rsvp-form-target='pressCheckbox']")
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")

      elected.checked = true
      elected.dispatchEvent(new Event("change", { bubbles: true }))
      press.checked = true
      press.dispatchEvent(new Event("change", { bubbles: true }))
      await tick()

      expect(btn.disabled).toBe(true)
    })

    it("allows submit when both roles checked and fields filled", async () => {
      await startApp(buildHTML({ dob: "2000-01-01" }))
      const elected = document.querySelector("[data-rsvp-form-target='electedCheckbox']")
      const press = document.querySelector("[data-rsvp-form-target='pressCheckbox']")
      const office = document.querySelector("[data-rsvp-form-target='electedOffice']")
      const outlet = document.querySelector("[data-rsvp-form-target='pressOutlet']")
      const btn = document.querySelector("[data-rsvp-form-target='yesButton']")

      elected.checked = true
      elected.dispatchEvent(new Event("change", { bubbles: true }))
      office.value = "Mayor"
      office.dispatchEvent(new Event("input", { bubbles: true }))

      press.checked = true
      press.dispatchEvent(new Event("change", { bubbles: true }))
      outlet.value = "KQED"
      outlet.dispatchEvent(new Event("input", { bubbles: true }))
      await tick()

      expect(btn.disabled).toBe(false)
    })
  })
})
