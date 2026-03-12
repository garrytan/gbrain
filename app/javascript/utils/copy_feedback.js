// Copy text to clipboard and temporarily show "Copied!" on the button.
export function copyWithFeedback(text, btn) {
  navigator.clipboard.writeText(text).then(() => {
    if (!btn) return
    const original = btn.textContent
    btn.textContent = "Copied!"
    setTimeout(() => { btn.textContent = original }, 1500)
  }).catch(console.warn)
}
