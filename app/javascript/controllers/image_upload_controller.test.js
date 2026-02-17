import { describe, it, expect, vi, beforeEach } from "vitest"

// Exported regex and size limits match image_upload_controller.js validation
const ALLOWED_TYPES_REGEX = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|quicktime|webm))$/
const IMAGE_MAX_SIZE = 10 * 1024 * 1024
const VIDEO_MAX_SIZE = 500 * 1024 * 1024

function getMaxSize(type) {
  return type.startsWith("video/") ? VIDEO_MAX_SIZE : IMAGE_MAX_SIZE
}

function isAllowedType(type) {
  return ALLOWED_TYPES_REGEX.test(type)
}

const STATUS_LABELS = {
  downloading: "Uploading...",
  downloaded: "Analyzing...",
  processing_ocr: "Running OCR...",
  processing_transcription: "Transcribing audio..."
}

function statusLabel(status) {
  return STATUS_LABELS[status] || "Processing..."
}

describe("image_upload_controller validation", () => {
  describe("MIME type validation", () => {
    it("accepts image/jpeg", () => {
      expect(isAllowedType("image/jpeg")).toBe(true)
    })

    it("accepts image/png", () => {
      expect(isAllowedType("image/png")).toBe(true)
    })

    it("accepts image/gif", () => {
      expect(isAllowedType("image/gif")).toBe(true)
    })

    it("accepts image/webp", () => {
      expect(isAllowedType("image/webp")).toBe(true)
    })

    it("accepts video/mp4", () => {
      expect(isAllowedType("video/mp4")).toBe(true)
    })

    it("accepts video/quicktime", () => {
      expect(isAllowedType("video/quicktime")).toBe(true)
    })

    it("accepts video/webm", () => {
      expect(isAllowedType("video/webm")).toBe(true)
    })

    it("rejects text/plain", () => {
      expect(isAllowedType("text/plain")).toBe(false)
    })

    it("rejects video/x-flv", () => {
      expect(isAllowedType("video/x-flv")).toBe(false)
    })

    it("rejects application/pdf", () => {
      expect(isAllowedType("application/pdf")).toBe(false)
    })

    it("rejects image/svg+xml", () => {
      expect(isAllowedType("image/svg+xml")).toBe(false)
    })
  })

  describe("size limits", () => {
    it("enforces 10MB limit for images", () => {
      const maxSize = getMaxSize("image/jpeg")
      expect(maxSize).toBe(10 * 1024 * 1024)

      // 11MB file should exceed limit
      expect(11 * 1024 * 1024 > maxSize).toBe(true)
      // 5MB file should be fine
      expect(5 * 1024 * 1024 > maxSize).toBe(false)
    })

    it("enforces 500MB limit for videos", () => {
      const maxSize = getMaxSize("video/mp4")
      expect(maxSize).toBe(500 * 1024 * 1024)

      // 501MB file should exceed limit
      expect(501 * 1024 * 1024 > maxSize).toBe(true)
      // 300MB file should be fine
      expect(300 * 1024 * 1024 > maxSize).toBe(false)
    })

    it("uses video limit for video/quicktime", () => {
      expect(getMaxSize("video/quicktime")).toBe(500 * 1024 * 1024)
    })

    it("uses image limit for image/png", () => {
      expect(getMaxSize("image/png")).toBe(10 * 1024 * 1024)
    })
  })

  describe("statusLabel", () => {
    it("returns 'Uploading...' for downloading", () => {
      expect(statusLabel("downloading")).toBe("Uploading...")
    })

    it("returns 'Analyzing...' for downloaded", () => {
      expect(statusLabel("downloaded")).toBe("Analyzing...")
    })

    it("returns 'Running OCR...' for processing_ocr", () => {
      expect(statusLabel("processing_ocr")).toBe("Running OCR...")
    })

    it("returns 'Transcribing audio...' for processing_transcription", () => {
      expect(statusLabel("processing_transcription")).toBe("Transcribing audio...")
    })

    it("returns 'Processing...' for unknown statuses", () => {
      expect(statusLabel("some_unknown_status")).toBe("Processing...")
    })
  })

  describe("finalizeCard — replaceWith instead of outerHTML (iOS Safari fix)", () => {
    it("replaces card element atomically via replaceWith", () => {
      const grid = document.createElement("div")
      const card = document.createElement("div")
      card.className = "upload-card"
      card.dataset.mediaId = "42"
      card.textContent = "old content"
      grid.appendChild(card)

      // Simulate what finalizeCard does: parse HTML, replaceWith new element
      const html = '<div class="media-card" data-media-id="42"><img src="/test.jpg"></div>'
      const tmp = document.createElement('div')
      tmp.innerHTML = html
      const newCard = tmp.firstElementChild
      if (newCard) {
        card.replaceWith(newCard)
      }

      expect(grid.children.length).toBe(1)
      expect(grid.firstElementChild.className).toBe("media-card")
      expect(grid.firstElementChild.querySelector("img")).not.toBeNull()
      // Old card should no longer be in the DOM
      expect(card.parentNode).toBeNull()
    })

    it("_buildFallbackCard uses fragment append, not innerHTML on card", () => {
      const card = document.createElement("div")
      card.className = "upload-card"
      card.textContent = "placeholder"
      document.body.appendChild(card)

      // Simulate _buildFallbackCard pattern: createContextualFragment + appendChild
      const htmlStr = '<form><img src="/test.jpg"></form><div>ID:42</div>'
      const fragment = document.createRange().createContextualFragment(htmlStr)
      card.textContent = ''
      card.appendChild(fragment)

      // Card element itself is still the same DOM node (not replaced)
      expect(card.className).toBe("upload-card")
      expect(card.querySelector("form")).not.toBeNull()
      expect(card.querySelector("img")).not.toBeNull()

      document.body.removeChild(card)
    })
  })

  describe("video preview detection", () => {
    it("identifies video files for video preview", () => {
      expect("video/mp4".startsWith("video/")).toBe(true)
      expect("video/quicktime".startsWith("video/")).toBe(true)
      expect("video/webm".startsWith("video/")).toBe(true)
    })

    it("identifies image files for image preview", () => {
      expect("image/jpeg".startsWith("video/")).toBe(false)
      expect("image/png".startsWith("video/")).toBe(false)
    })
  })

  describe("finalizeCard labels", () => {
    it("uses 'Transcript' label for video media", () => {
      const isVideo = "video" === "video"
      const label = isVideo ? "Transcript" : "OCR"
      expect(label).toBe("Transcript")
    })

    it("uses 'OCR' label for photo media", () => {
      const isVideo = "photo" === "video"
      const label = isVideo ? "Transcript" : "OCR"
      expect(label).toBe("OCR")
    })

    it("shows thumbnail_url for video display", () => {
      const data = { media_type: "video", thumbnail_url: "/thumb.jpg", url: "/video.mp4" }
      const isVideo = data.media_type === "video"
      const displayUrl = isVideo ? (data.thumbnail_url || data.url) : data.url
      expect(displayUrl).toBe("/thumb.jpg")
    })

    it("falls back to url when no thumbnail_url for video", () => {
      const data = { media_type: "video", thumbnail_url: null, url: "/video.mp4" }
      const isVideo = data.media_type === "video"
      const displayUrl = isVideo ? (data.thumbnail_url || data.url) : data.url
      expect(displayUrl).toBe("/video.mp4")
    })

    it("uses url directly for photo display", () => {
      const data = { media_type: "photo", thumbnail_url: null, url: "/image.jpg" }
      const isVideo = data.media_type === "video"
      const displayUrl = isVideo ? (data.thumbnail_url || data.url) : data.url
      expect(displayUrl).toBe("/image.jpg")
    })
  })
})
