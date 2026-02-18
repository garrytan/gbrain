// Shared utility for inserting text into a textarea at a specific position.
// Used by media_actions_controller (copy embed) and section_image_controller (insert media embed).

/**
 * Insert text at a specific position in a textarea.
 * Dispatches an 'input' event for dirty tracking and autoresize.
 *
 * @param {HTMLTextAreaElement} textarea
 * @param {string} text - The text to insert
 * @param {number} position - Character index to insert at
 * @returns {number} The cursor position after insertion
 */
export function insertAtPosition(textarea, text, position) {
  const before = textarea.value.substring(0, position)
  const after = textarea.value.substring(position)
  textarea.value = before + text + after

  const newCursorPos = position + text.length
  textarea.selectionStart = newCursorPos
  textarea.selectionEnd = newCursorPos
  textarea.focus()

  textarea.dispatchEvent(new Event("input", { bubbles: true }))
  return newCursorPos
}

/**
 * Insert text at the current cursor position in a textarea.
 * If there's a selection, replaces the selected text.
 * Dispatches an 'input' event for dirty tracking and autoresize.
 *
 * @param {HTMLTextAreaElement} textarea
 * @param {string} text - The text to insert
 * @returns {number} The cursor position after insertion
 */
export function insertAtCursor(textarea, text) {
  const start = textarea.selectionStart
  const end = textarea.selectionEnd
  const before = textarea.value.substring(0, start)
  const after = textarea.value.substring(end)
  textarea.value = before + text + after

  const newCursorPos = start + text.length
  textarea.selectionStart = newCursorPos
  textarea.selectionEnd = newCursorPos
  textarea.focus()

  textarea.dispatchEvent(new Event("input", { bubbles: true }))
  return newCursorPos
}
