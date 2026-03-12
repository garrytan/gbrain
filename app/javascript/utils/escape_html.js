// Escape HTML special characters to prevent XSS in innerHTML assignments.
const escapeEl = document.createElement("div")

export function escapeHtml(str) {
  escapeEl.textContent = str
  return escapeEl.innerHTML
}
