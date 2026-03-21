import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["link"]

  activate(event) {
    this.linkTargets.forEach(link => {
      link.classList.remove("border-bridge", "text-earth-dark")
      link.classList.add("border-transparent", "text-hills")
    })

    event.currentTarget.classList.remove("border-transparent", "text-hills")
    event.currentTarget.classList.add("border-bridge", "text-earth-dark")
  }
}
