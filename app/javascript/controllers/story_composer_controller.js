import { Controller } from "@hotwired/stimulus"

// Manages the sticky sidebar composer on Story Finder pages.
// Admin clicks [+] on cluster cards or individual articles to add
// URLs/headlines to the textarea, then submits to generate a post.
//
// Targets:
//   textarea  — the composition area (dark, monospace)
//   count     — the "N items" badge in the header
//
// Actions:
//   add(event)       — reads data-urls + data-headline from [+] button,
//                       appends "# headline\nurl1\nurl2\n\n" to textarea
//   addSingle(event) — reads data-url, appends single URL line to textarea
//   clear()          — empties textarea, resets item count
export default class extends Controller {
  static targets = ["textarea", "count"]

  add(event) {
    event.preventDefault()
    const btn = event.currentTarget
    const headline = btn.dataset.headline || ""
    const urls = JSON.parse(btn.dataset.urls || "[]")

    if (urls.length === 0) return

    let block = ""
    if (headline) block += `# ${headline}\n`
    urls.forEach(url => { block += `${url}\n` })
    block += "\n"

    this.appendToTextarea(block)
    this.updateCount()
    this.flashButton(btn)
  }

  addSingle(event) {
    event.preventDefault()
    const btn = event.currentTarget
    const url = btn.dataset.url || ""
    if (!url) return

    this.appendToTextarea(`${url}\n`)
    this.updateCount()
    this.flashButton(btn)
  }

  clear() {
    this.textareaTarget.value = ""
    this.updateCount()
    this.autoResize()
  }

  // ─── Private ────────────────────────────────────────────

  appendToTextarea(text) {
    const ta = this.textareaTarget
    // If there's existing content and it doesn't end with double newline, add spacing
    if (ta.value && !ta.value.endsWith("\n\n")) {
      ta.value += ta.value.endsWith("\n") ? "\n" : "\n\n"
    }
    ta.value += text
    this.autoResize()
    // Scroll to bottom of textarea
    ta.scrollTop = ta.scrollHeight
  }

  updateCount() {
    if (!this.hasCountTarget) return
    // Count URL lines (lines starting with http)
    const lines = this.textareaTarget.value.split("\n")
    const urlCount = lines.filter(l => l.startsWith("http")).length
    this.countTarget.textContent = `${urlCount} item${urlCount !== 1 ? "s" : ""}`
  }

  autoResize() {
    const ta = this.textareaTarget
    ta.style.height = "auto"
    ta.style.height = Math.max(200, ta.scrollHeight) + "px"
  }

  flashButton(btn) {
    btn.classList.add("composer-added")
    setTimeout(() => btn.classList.remove("composer-added"), 600)
  }
}
