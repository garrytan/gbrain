import { Controller } from "@hotwired/stimulus"

// Reusable Google Places Autocomplete controller.
// Attach to any element containing an address input:
//
//   <div data-controller="places-autocomplete">
//     <input data-places-autocomplete-target="input" ...>
//   </div>
//
// Dispatches "place-selected" on the controller element when a place is chosen.

export default class extends Controller {
  static targets = ["input"]

  connect() {
    if (!this.hasInputTarget) return

    if (window.google?.maps?.places) {
      this.#setup()
    } else {
      // Queue setup for when the Google Maps script finishes loading
      const prev = window.initPlacesAutocomplete
      window.initPlacesAutocomplete = () => {
        if (prev) prev()
        this.#setup()
      }
    }
  }

  disconnect() {
    if (this.autocomplete) {
      google.maps.event.clearInstanceListeners(this.autocomplete)
      this.autocomplete = null
    }
  }

  #setup() {
    if (!this.hasInputTarget || this.autocomplete) return

    const bayArea = new google.maps.LatLngBounds(
      new google.maps.LatLng(36.8, -122.6),
      new google.maps.LatLng(38.0, -121.5)
    )

    this.autocomplete = new google.maps.places.Autocomplete(this.inputTarget, {
      bounds: bayArea,
      types: ["geocode"],
      componentRestrictions: { country: "us" },
      fields: ["formatted_address"]
    })

    this.autocomplete.addListener("place_changed", () => {
      const place = this.autocomplete.getPlace()
      if (place.formatted_address) {
        this.inputTarget.value = place.formatted_address
        this.inputTarget.dispatchEvent(new Event("input", { bubbles: true }))
        this.dispatch("place-selected", { detail: { address: place.formatted_address } })
      }
    })
  }
}
