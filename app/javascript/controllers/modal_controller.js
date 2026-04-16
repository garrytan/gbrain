import { Controller } from "@hotwired/stimulus"

// Generic modal show/hide/switch. Replaces inline <script> event listeners
// for data-show-modal, data-hide-modal, and data-switch-modal-from/to.
//
// Attach to a container that holds modal triggers (e.g., the page body or a
// specific section). Actions fire on buttons inside.
//
// Usage:
//   <div data-controller="modal">
//     <button data-action="modal#show" data-modal-id-param="my-modal">Open</button>
//     <button data-action="modal#hide" data-modal-id-param="my-modal">Close</button>
//     <button data-action="modal#switch"
//             data-modal-from-param="picker" data-modal-to-param="detail">Switch</button>
//   </div>
export default class extends Controller {
  show({ params: { id } }) {
    document.getElementById(id)?.style.setProperty("display", "flex")
  }

  hide({ params: { id } }) {
    document.getElementById(id)?.style.setProperty("display", "none")
  }

  switch({ params: { from, to } }) {
    document.getElementById(from)?.style.setProperty("display", "none")
    document.getElementById(to)?.style.setProperty("display", "flex")
  }
}
