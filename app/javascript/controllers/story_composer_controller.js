import { Controller } from "@hotwired/stimulus"

// Manages the sticky sidebar composer on Story Finder pages.
// Admin clicks [+] on cluster cards or individual articles to add
// URLs/headlines to the textarea, then submits to generate a post.
//
// When generateUrlValue is set, submit uses AJAX (stays on page,
// auto-clears, adds to queue). Otherwise falls back to standard form submit.
//
// On mobile (<lg), the composer is a slide-up drawer triggered by
// a floating action button (FAB). The FAB shows item count and
// pulses when items are added.
//
// Targets:
//   textarea   — the composition area (dark, monospace)
//   count      — the "N items" badge in the header
//   submitBtn  — the Generate button (disabled during AJAX)
//   outlineOnly — checkbox for outline-only mode
//   queue      — container for queued generation items
//   toast      — container for toast notifications
//   cluster    — all cluster cards (for keyboard navigation)
//   sidebar    — the composer sidebar div (for drawer toggle)
//   fab        — mobile floating action button
//   fabCount   — count badge inside the FAB
//   overlay    — backdrop overlay for mobile drawer
export default class extends Controller {
  static values = {
    generateUrl: { type: String, default: "" }
  }

  static targets = [
    "textarea", "count", "submitBtn", "outlineOnly",
    "queue", "toast", "cluster",
    "sidebar", "fab", "fabCount", "overlay"
  ]

  connect() {
    this.currentClusterIndex = -1
    this._handleKeydown = this.handleKeydown.bind(this)
    document.addEventListener("keydown", this._handleKeydown)
    this.restoreQueue()
  }

  disconnect() {
    document.removeEventListener("keydown", this._handleKeydown)
    // Ensure body scroll is restored if drawer was open
    document.body.style.overflow = ""
  }

  // ─── Mobile Drawer ──────────────────────────────────────

  toggleDrawer() {
    if (!this.hasSidebarTarget) return

    const isOpen = this.sidebarTarget.classList.toggle("composer-open")

    if (this.hasOverlayTarget) {
      this.overlayTarget.classList.toggle("hidden", !isOpen)
    }

    // Lock/unlock body scroll
    document.body.style.overflow = isOpen ? "hidden" : ""
  }

  // ─── Cluster [+] Actions ───────────────────────────────

  add(event) {
    event.preventDefault()
    const btn = event.currentTarget
    const headline = btn.dataset.headline || ""
    const brief = btn.dataset.brief || ""
    const urls = JSON.parse(btn.dataset.urls || "[]")

    if (urls.length === 0 && !brief) return

    this.appendToTextarea(this.buildPromptBlock(headline, brief, urls))
    this.updateCount()
    this.flashButton(btn)
    this.pulseFab()
  }

  addSingle(event) {
    event.preventDefault()
    const btn = event.currentTarget
    const url = btn.dataset.url || ""
    if (!url) return

    this.appendToTextarea(`${url}\n`)
    this.updateCount()
    this.flashButton(btn)
    this.pulseFab()
  }

  clear() {
    this.textareaTarget.value = ""
    this.updateCount()
    this.autoResize()
  }

  // ─── Submit (AJAX or fallback) ─────────────────────────

  async submit(event) {
    if (event) event.preventDefault()

    const prompt = this.textareaTarget.value.trim()
    if (!prompt) return

    if (!this.generateUrlValue) {
      // Fallback: standard form POST
      const form = document.createElement("form")
      form.method = "POST"
      form.action = "/admin/posts/generate_from_urls"
      const input = document.createElement("input")
      input.name = "prompt"
      input.value = prompt
      input.type = "hidden"
      const token = document.createElement("input")
      token.name = "authenticity_token"
      token.value = this.csrfToken()
      token.type = "hidden"
      form.appendChild(input)
      form.appendChild(token)
      document.body.appendChild(form)
      form.submit()
      return
    }

    // AJAX mode
    const headline = this.extractHeadline(prompt)
    this.setSubmitting(true)

    try {
      const outlineOnly = this.hasOutlineOnlyTarget && this.outlineOnlyTarget.checked ? "1" : "0"
      const response = await fetch(this.generateUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Accept": "application/json",
          "X-CSRF-Token": this.csrfToken()
        },
        body: `prompt=${encodeURIComponent(prompt)}&outline_only=${outlineOnly}`
      })

      if (!response.ok) {
        let errorMsg = "Generation failed"
        try {
          const errorData = await response.json()
          errorMsg = errorData.error || errorMsg
        } catch { /* non-JSON error response */ }
        this.showToast(errorMsg, "error")
        return
      }

      let data
      try {
        data = await response.json()
      } catch {
        this.showToast("Session expired — please reload the page", "error")
        return
      }

      // Success: clear, queue, toast
      this.clear()
      this.addToQueue({ editUrl: data.edit_url, headline: headline || data.title || "Untitled" })
      this.showToast(`Queued: ${headline || "Post"}`, "success")
    } catch {
      this.showToast("Network error — please try again", "error")
    } finally {
      this.setSubmitting(false)
    }
  }

  // ─── Generate Top 3 ───────────────────────────────────

  async generateTop3(event) {
    if (event) event.preventDefault()
    if (!this.hasClusterTarget) return

    const clusters = this.clusterTargets.slice(0, 3)
    if (clusters.length === 0) return

    for (const cluster of clusters) {
      const headline = cluster.dataset.clusterHeadline || ""
      const brief = cluster.dataset.clusterBrief || ""
      const urls = JSON.parse(cluster.dataset.clusterUrls || "[]")
      if (urls.length === 0 && !brief) continue

      this.textareaTarget.value = this.buildPromptBlock(headline, brief, urls)
      this.updateCount()
      this.autoResize()

      await this.submit()
      // Small delay between sequential requests
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }

  // ─── Keyboard Shortcuts ────────────────────────────────

  handleKeydown(event) {
    // Don't intercept when typing in inputs
    const tag = event.target.tagName
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
    if (event.metaKey || event.ctrlKey || event.altKey) return

    switch (event.key) {
      case "j": this.navigateCluster(1); event.preventDefault(); break
      case "k": this.navigateCluster(-1); event.preventDefault(); break
      case "a": this.addFocusedCluster(); event.preventDefault(); break
      case "g": this.submit(); event.preventDefault(); break
      case "Escape": this.closeDrawer(); break
    }
  }

  navigateCluster(direction) {
    if (!this.hasClusterTarget) return
    const clusters = this.clusterTargets

    // Remove current focus
    if (this.currentClusterIndex >= 0 && this.currentClusterIndex < clusters.length) {
      clusters[this.currentClusterIndex].classList.remove("cluster-focused")
    }

    this.currentClusterIndex += direction
    if (this.currentClusterIndex < 0) this.currentClusterIndex = 0
    if (this.currentClusterIndex >= clusters.length) this.currentClusterIndex = clusters.length - 1

    const target = clusters[this.currentClusterIndex]
    target.classList.add("cluster-focused")
    if (target.scrollIntoView) target.scrollIntoView({ behavior: "smooth", block: "center" })
  }

  addFocusedCluster() {
    if (!this.hasClusterTarget || this.currentClusterIndex < 0) return
    const cluster = this.clusterTargets[this.currentClusterIndex]
    if (!cluster) return

    // Click the [+] button on the focused cluster
    const addBtn = cluster.querySelector("[data-action*='story-composer#add']")
    if (addBtn) addBtn.click()
  }

  // ─── Queue Management ─────────────────────────────────

  addToQueue({ editUrl, headline }) {
    const item = { editUrl, headline, timestamp: Date.now() }

    // Show queue section
    if (this.hasQueueTarget) {
      this.queueTarget.style.display = ""
      this.queueTarget.insertAdjacentHTML("beforeend", this.renderQueueItem(item))
    }

    // Persist to sessionStorage
    const queue = this.loadQueueFromStorage()
    queue.push(item)
    sessionStorage.setItem("storyComposerQueue", JSON.stringify(queue))
  }

  restoreQueue() {
    if (!this.hasQueueTarget) return
    const queue = this.loadQueueFromStorage()
    if (queue.length === 0) return

    this.queueTarget.style.display = ""
    for (const item of queue) {
      this.queueTarget.insertAdjacentHTML("beforeend", this.renderQueueItem(item))
    }
  }

  loadQueueFromStorage() {
    try {
      return JSON.parse(sessionStorage.getItem("storyComposerQueue") || "[]")
    } catch { return [] }
  }

  // ─── Toast Notifications ───────────────────────────────

  showToast(message, type = "success") {
    if (!this.hasToastTarget) return

    const toast = document.createElement("div")
    toast.className = `composer-toast toast-${type}`
    toast.textContent = message
    this.toastTarget.appendChild(toast)

    setTimeout(() => {
      toast.style.opacity = "0"
      setTimeout(() => toast.remove(), 300)
    }, 3000)
  }

  // ─── Private ──────────────────────────────────────────

  buildPromptBlock(headline, brief, urls) {
    let block = ""
    if (headline) block += `# ${headline}\n`
    if (brief) block += `${brief}\n`
    block += "\n"
    urls.forEach(url => { block += `${url}\n` })
    if (urls.length > 0) block += "\n"
    return block
  }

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
    if (!this.hasCountTarget && !this.hasFabCountTarget) return
    // Count URL lines (lines starting with http)
    const lines = this.textareaTarget.value.split("\n")
    const urlCount = lines.filter(l => l.startsWith("http")).length
    const label = `${urlCount} item${urlCount !== 1 ? "s" : ""}`

    if (this.hasCountTarget) {
      this.countTarget.textContent = label
    }
    if (this.hasFabCountTarget) {
      this.fabCountTarget.textContent = urlCount
    }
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

  pulseFab() {
    if (!this.hasFabTarget) return
    this.fabTarget.classList.add("pulse")
    setTimeout(() => this.fabTarget.classList.remove("pulse"), 600)
  }

  closeDrawer() {
    if (!this.hasSidebarTarget) return
    if (!this.sidebarTarget.classList.contains("composer-open")) return
    this.toggleDrawer()
  }

  renderQueueItem({ editUrl, headline }) {
    const displayHeadline = (headline || "Untitled").substring(0, 40)
    return `<div class="queue-item">
      <span style="color: #16a34a;">&#10003;</span>
      <a href="${this.escapeHtml(editUrl)}" target="_blank" rel="noopener">
        ${this.escapeHtml(displayHeadline)}${(headline || "").length > 40 ? "..." : ""}
        <span style="font-size: 10px;">&#8599;</span>
      </a>
    </div>`
  }

  extractHeadline(prompt) {
    const lines = prompt.split("\n")
    const headlineLine = lines.find(l => l.startsWith("# "))
    return headlineLine ? headlineLine.substring(2).trim() : ""
  }

  csrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]')
    return meta ? meta.content : ""
  }

  setSubmitting(isSubmitting) {
    if (!this.hasSubmitBtnTarget) return
    this.submitBtnTarget.disabled = isSubmitting
    if (isSubmitting) {
      this.submitBtnTarget.dataset.originalText = this.submitBtnTarget.textContent
      this.submitBtnTarget.textContent = "Generating..."
      this.submitBtnTarget.style.opacity = "0.7"
    } else {
      this.submitBtnTarget.textContent = this.submitBtnTarget.dataset.originalText || "Generate Post →"
      this.submitBtnTarget.style.opacity = ""
    }
  }

  escapeHtml(str) {
    if (!str) return ""
    const div = document.createElement("div")
    div.textContent = String(str)
    return div.innerHTML
  }
}
