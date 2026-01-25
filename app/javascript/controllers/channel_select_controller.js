import { Controller } from "@hotwired/stimulus"
import Choices from "choices.js"

export default class extends Controller {
  static targets = ["select"]

  connect() {
    this.choices = []
    this.selectTargets.forEach(select => {
      const choice = new Choices(select, {
        removeItemButton: true,
        placeholderValue: "Type to search...",
        searchPlaceholderValue: "Type to search...",
        noResultsText: "No results found",
        noChoicesText: "No options available",
        itemSelectText: "",
        shouldSort: false
      })
      this.choices.push(choice)
    })
  }

  disconnect() {
    this.choices.forEach(choice => {
      choice.destroy()
    })
    this.choices = []
  }
}
