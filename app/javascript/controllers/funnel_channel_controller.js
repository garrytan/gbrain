import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  navigate(event) {
    const frame = document.getElementById("onboarding_funnel")
    if (frame) frame.src = event.target.value
  }
}
