import { Controller } from "@hotwired/stimulus"

// Drives the "+ Add Race" form on the admin election page.
// Shows/hides location + district fields based on the chosen preset, prefills
// the office title, suggests matching existing office titles, and renders a
// client-side preview of the OCD ID + final race name (mirroring
// OcdIdBuilder.for_race in app/services/ocd_id_builder.rb).
export default class extends Controller {
  static targets = [
    "preset", "district", "districtField",
    "county", "countyField", "place", "placeField",
    "officeTitle", "officeTitleHint", "officeTitleList",
    "preview", "submit"
  ]
  static values = { presets: Array, officeTitles: Object }

  connect() {
    this.refreshPreview()
  }

  currentPreset() {
    const key = this.presetTarget.value
    return this.presetsValue.find(p => p.key === key)
  }

  presetChanged() {
    const preset = this.currentPreset()
    this.toggle(this.districtFieldTarget, !!(preset && preset.needs_district))
    this.toggle(this.countyFieldTarget, !!(preset && preset.scope === "county"))
    this.toggle(this.placeFieldTarget, !!(preset && (preset.scope === "city")))

    if (preset) {
      // Always reset office title to the preset default when the kind changes.
      this.officeTitleTarget.value = preset.default_office_title || ""
      this.officeTitleTarget.readOnly = !preset.office_title_editable && !!preset.default_office_title
      this.officeTitleHintTarget.textContent = preset.office_title_editable
        ? "Type the office name (e.g. Governor, Mayor, Attorney General)."
        : `Locked to "${preset.default_office_title}" for this kind.`
    } else {
      this.officeTitleTarget.value = ""
      this.officeTitleTarget.readOnly = false
      this.officeTitleHintTarget.textContent = "Pick a kind above to see suggestions."
    }

    this.refreshOfficeSuggestions()
    this.refreshPreview()
  }

  refreshOfficeSuggestions() {
    const base = this.computeOcdBase()
    const titles = (base && this.officeTitlesValue[base]) || []
    this.officeTitleListTarget.innerHTML = titles.map(t => `<option value="${this.escape(t)}">`).join("")
  }

  refreshPreview() {
    const preset = this.currentPreset()
    if (!preset) {
      this.previewTarget.innerHTML = "Pick a race kind to see a preview."
      this.setSubmitEnabled(false)
      return
    }

    this.refreshOfficeSuggestions()

    const issues = []
    if (preset.scope === "county" && !this.countyTarget.value) issues.push("pick a county")
    if (preset.scope === "city" && !this.placeTarget.value) issues.push("pick a city")
    if (preset.needs_district && !this.districtTarget.value) issues.push("enter a district number")
    const officeTitle = (this.officeTitleTarget.value || preset.default_office_title || "").trim()
    if (!officeTitle) issues.push("enter an office title")

    if (issues.length) {
      this.previewTarget.innerHTML = `<span style="color: #b91c1c;">Needs: ${issues.join(", ")}.</span>`
      this.setSubmitEnabled(false)
      return
    }

    const ocdId = this.computeOcdId(preset)
    if (!ocdId) {
      this.previewTarget.innerHTML = `<span style="color: #b91c1c;">Couldn't build an OCD ID for this combination.</span>`
      this.setSubmitEnabled(false)
      return
    }

    const districtNum = preset.needs_district ? parseInt(this.districtTarget.value, 10) : null
    const name = districtNum ? `${officeTitle} District ${districtNum}` : officeTitle
    this.previewTarget.innerHTML =
      `<strong>Will create:</strong> ${this.escape(name)}` +
      `<br><span style="font-family: ui-monospace, monospace; color: #6b7280;">${this.escape(ocdId)}</span>`
    this.setSubmitEnabled(true)
  }

  // Mirrors OcdIdBuilder.jurisdiction_base for the relevant scopes.
  computeOcdBase() {
    const preset = this.currentPreset()
    if (!preset) return null
    const PREFIX = "ocd-division/country:us"
    const STATE = `${PREFIX}/state:ca`
    if (preset.scope === "state") return STATE
    if (preset.scope === "county") {
      const slug = this.countyTarget.value
      return slug ? `${STATE}/county:${slug}` : null
    }
    if (preset.scope === "city") {
      const slug = this.placeTarget.value
      return slug ? `${STATE}/place:${slug}` : null
    }
    return null
  }

  // Mirrors OcdIdBuilder.for_race for the supported district types.
  // KEEP IN SYNC with app/services/ocd_id_builder.rb#for_race — if you add a
  // district_type case there (e.g. "school_district"), add it here too or the
  // live preview will silently show the wrong OCD ID.
  computeOcdId(preset) {
    const base = this.computeOcdBase()
    if (!base) return null
    const PREFIX = "ocd-division/country:us"
    const STATE = `${PREFIX}/state:ca`
    const num = preset.needs_district ? parseInt(this.districtTarget.value, 10) : null

    switch (preset.district_type) {
      case "assembly":     return num ? `${STATE}/sldl:${num}` : base
      case "senate":       return num ? `${STATE}/sldu:${num}` : base
      case "congressional":return num ? `${STATE}/cd:${num}` : base
      case "supervisor": {
        // SF is a consolidated city-county; supervisors always use county form.
        const countyBase = base.includes("/county:") ? base : base.replace("/place:san_francisco", "/county:san_francisco")
        return num && countyBase.includes("/county:") ? `${countyBase}/council_district:${num}` : base
      }
      case "council":      return num ? `${base}/council_district:${num}` : base
      case "bart":         return num ? `${PREFIX}/state:ca/special_district:bart/district:${num}` : null
      case "citywide":
      default:             return base
    }
  }

  setSubmitEnabled(enabled) {
    this.submitTarget.disabled = !enabled
    this.submitTarget.style.opacity = enabled ? "1" : "0.5"
    this.submitTarget.style.cursor = enabled ? "pointer" : "not-allowed"
  }

  toggle(el, on) {
    if (!el) return
    el.hidden = !on
  }

  escape(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
  }
}
