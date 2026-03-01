import { Controller } from "@hotwired/stimulus"

// Generic tab switcher for admin pages.
// Toggles visibility of panels and active state of tab headers.
//
// Usage:
//   <div data-controller="tabs" data-tabs-default-value="finder">
//     <div data-tabs-target="tab" data-action="click->tabs#switch" data-tabs-id-param="overview">Overview</div>
//     <div data-tabs-target="tab" data-action="click->tabs#switch" data-tabs-id-param="finder">Story Finder</div>
//     <div data-tabs-target="panel" data-tabs-id="overview" class="hidden">...</div>
//     <div data-tabs-target="panel" data-tabs-id="finder">...</div>
//   </div>
export default class extends Controller {
  static targets = ["tab", "panel"]
  static values = { default: String }

  connect() {
    const hash = window.location.hash.replace("#", "")
    const validTab = hash && this.tabTargets.some(t => t.dataset.tabsIdParam === hash)
    this.showTab(validTab ? hash : this.defaultValue)
  }

  switch(event) {
    const id = event.params.id
    this.showTab(id)
    history.replaceState(null, "", `#${id}`)
  }

  showTab(id) {
    this.tabTargets.forEach(tab => {
      const isActive = tab.dataset.tabsIdParam === id
      tab.classList.toggle("active", isActive)
    })
    this.panelTargets.forEach(panel => {
      const isVisible = panel.dataset.tabsId === id
      panel.classList.toggle("hidden", !isVisible)
    })
  }
}
