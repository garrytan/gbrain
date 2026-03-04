/**
 * Shared name validation gate for real-name community enforcement.
 * Used by apply form, membership form, and account settings.
 */

let inflightController = null

/**
 * Validate a name against the server-side name validation service.
 * Returns { valid, reason, message } or { valid: true } on any error.
 */
export async function validateName(name) {
  // Abort prior inflight request
  if (inflightController) {
    inflightController.abort()
  }
  inflightController = new AbortController()

  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || ""

  try {
    const response = await fetch("/validate_name", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-CSRF-Token": csrfToken,
      },
      body: new URLSearchParams({ name }),
      signal: inflightController.signal,
    })

    if (!response.ok) {
      return { valid: true, reason: "valid", message: "" }
    }

    const data = await response.json()
    return data
  } catch (e) {
    if (e.name === "AbortError") {
      // Request was aborted by a newer call — return valid to avoid blocking
      return { valid: true, reason: "valid", message: "" }
    }
    return { valid: true, reason: "valid", message: "" }
  } finally {
    inflightController = null
  }
}

/**
 * Render a name warning below the given container element.
 * Replaces any existing warning (no stacking).
 *
 * @param {HTMLElement} container - Element to append warning after
 * @param {Object} result - { valid, reason, message } from validateName
 * @param {Object} options - { onConfirm: Function }
 */
export function renderNameWarning(container, result, { onConfirm } = {}) {
  clearNameWarning(container)

  const warning = document.createElement("div")
  warning.className = "name-gate-warning"
  warning.setAttribute("data-name-gate-warning", "true")
  warning.innerHTML = `
    <div class="mt-2 p-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-800">
      <p class="mb-2">${escapeHtml(result.message)}</p>
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" class="name-gate-confirm rounded border-amber-300 text-amber-600 focus:ring-amber-500">
        <span>Yes, this is my real full name</span>
      </label>
    </div>
  `

  const checkbox = warning.querySelector(".name-gate-confirm")
  checkbox.addEventListener("change", () => {
    if (checkbox.checked && onConfirm) {
      onConfirm()
    }
  })

  container.appendChild(warning)
}

/**
 * Remove any existing name warning from the container.
 */
export function clearNameWarning(container) {
  if (!container) return
  const existing = container.querySelector("[data-name-gate-warning]")
  if (existing) {
    existing.remove()
  }
}

function escapeHtml(str) {
  const div = document.createElement("div")
  div.textContent = str
  return div.innerHTML
}
