import { Controller } from "@hotwired/stimulus"

// Auto-expands pasted social media URLs into embed syntax.
//
// Attached to the body textarea via `data-controller="embed-expander"`.
// On paste, scans for URLs on their own lines and wraps them in
// {{youtube:URL}}, {{tweet:URL}}, {{instagram:URL}}, {{tiktok:URL}},
// or {{threads:URL}} syntax.
//
// Guards:
// - Does NOT expand URLs mid-paragraph (must be on own line)
// - Does NOT double-wrap already-wrapped URLs
// - Does NOT expand inside fenced code blocks (``` ... ```)
// - Preserves cursor position after expansion

export default class extends Controller {
  connect() {
    this._pasteHandler = this._onPaste.bind(this)
    this.element.addEventListener("paste", this._pasteHandler)
  }

  disconnect() {
    this.element.removeEventListener("paste", this._pasteHandler)
  }

  _onPaste(event) {
    // Let the paste happen first, then process
    setTimeout(() => this._expandUrls(), 0)
  }

  _expandUrls() {
    const textarea = this.element
    const text = textarea.value
    const cursorPos = textarea.selectionStart

    // Split into lines, track code block state
    const lines = text.split("\n")
    let changed = false
    let inCodeBlock = false
    let charOffset = 0
    let cursorShift = 0

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const lineStart = charOffset
      charOffset += line.length + 1 // +1 for \n

      // Track fenced code blocks
      if (line.trimStart().startsWith("```")) {
        inCodeBlock = !inCodeBlock
        continue
      }
      if (inCodeBlock) continue

      // Only expand URLs that are alone on their line (trimmed)
      const trimmed = line.trim()
      if (!trimmed) continue

      // Skip if already wrapped in embed syntax
      if (/^\{\{(youtube|tweet|media|card|pdf|excerpt|instagram|tiktok|threads):/.test(trimmed)) continue

      // Check for YouTube URL
      const ytMatch = trimmed.match(/^(https?:\/\/)?(www\.|m\.)?(youtube\.com\/(watch\?v=|shorts\/)|youtu\.be\/)[\w\-]+(\S*)$/)
      if (ytMatch && trimmed === line.trim()) {
        // Ensure it's the only thing on the line
        const url = trimmed.startsWith("http") ? trimmed : "https://" + trimmed
        const newLine = `{{youtube:${url}}}`
        const lengthDiff = newLine.length - line.trimStart().length

        // Preserve leading whitespace
        const leadingWs = line.match(/^(\s*)/)[1]
        lines[i] = leadingWs + newLine
        changed = true

        if (lineStart + line.length < cursorPos) {
          cursorShift += lengthDiff
        }
        continue
      }

      // Check for X/Twitter URL
      const twitterMatch = trimmed.match(/^(https?:\/\/)?(www\.)?(x\.com|twitter\.com)\/\w+\/status\/\d+(\S*)$/)
      if (twitterMatch && trimmed === line.trim()) {
        const url = trimmed.startsWith("http") ? trimmed : "https://" + trimmed
        const newLine = `{{tweet:${url}}}`
        const lengthDiff = newLine.length - line.trimStart().length

        const leadingWs = line.match(/^(\s*)/)[1]
        lines[i] = leadingWs + newLine
        changed = true

        if (lineStart + line.length < cursorPos) {
          cursorShift += lengthDiff
        }
        continue
      }

      // Check for Instagram URL (post, reel, or IGTV — not profile URLs)
      const igMatch = trimmed.match(/^https?:\/\/(www\.|m\.)?instagram\.com\/(p|reel|tv)\/[\w-]+/)
      if (igMatch) {
        const newLine = `{{instagram:${trimmed}}}`
        const lengthDiff = newLine.length - line.trimStart().length
        const leadingWs = line.match(/^(\s*)/)[1]
        lines[i] = leadingWs + newLine
        changed = true
        if (lineStart + line.length < cursorPos) cursorShift += lengthDiff
        continue
      }

      // Check for TikTok URL (video or short URL)
      const ttMatch = trimmed.match(/^https?:\/\/(www\.|m\.)?(tiktok\.com\/@[^/]+\/video\/\d+|vm\.tiktok\.com\/\w+)/)
      if (ttMatch) {
        const newLine = `{{tiktok:${trimmed}}}`
        const lengthDiff = newLine.length - line.trimStart().length
        const leadingWs = line.match(/^(\s*)/)[1]
        lines[i] = leadingWs + newLine
        changed = true
        if (lineStart + line.length < cursorPos) cursorShift += lengthDiff
        continue
      }

      // Check for Threads URL (both threads.net and threads.com)
      const threadsMatch = trimmed.match(/^https?:\/\/(www\.)?threads\.(net|com)\/(@[^/]+\/post\/[\w-]+|t\/[\w-]+)/)
      if (threadsMatch) {
        const newLine = `{{threads:${trimmed}}}`
        const lengthDiff = newLine.length - line.trimStart().length
        const leadingWs = line.match(/^(\s*)/)[1]
        lines[i] = leadingWs + newLine
        changed = true
        if (lineStart + line.length < cursorPos) cursorShift += lengthDiff
        continue
      }
    }

    if (changed) {
      textarea.value = lines.join("\n")
      // Restore cursor position, adjusted for text expansion
      const newPos = Math.max(0, cursorPos + cursorShift)
      textarea.setSelectionRange(newPos, newPos)

      // Trigger input event so dirty tracking picks up the change
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    }
  }
}
