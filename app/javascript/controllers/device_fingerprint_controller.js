import { Controller } from "@hotwired/stimulus"

// Collects browser fingerprint components and POSTs to /device_fingerprints.
// Only POSTs when fingerprint changes (compared via SHA-256 hash in localStorage).
//
// Attached to <body> — runs on every page load.
//
// Components collected (each independently — one failure doesn't kill the rest):
//   - Screen resolution, depth, pixel ratio
//   - Canvas hash (SHA-256 of canvas data URL, unique per GPU/font rendering)
//   - WebGL renderer/vendor
//   - Timezone, language, platform
//   - Hardware concurrency, max touch points
//
// NOT collected: fonts (low value vs. latency cost)
export default class extends Controller {
  async connect() {
    // Backup device ID to localStorage for resilience against cookie clears
    const deviceId = this.element.dataset.deviceId
    if (deviceId) {
      try { localStorage.setItem("gl_device_id", deviceId) } catch {}
    }

    try {
      // Collect fingerprint components
      const components = await this.collectComponents()
      const hash = await this.hashComponents(components)

      // Only POST if fingerprint changed
      try {
        const storedHash = localStorage.getItem("gl_fp_hash")
        if (storedHash === hash && Object.keys(components).length > 0) return
      } catch {}

      // POST fingerprint to server
      const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
      if (!csrfToken) return

      try {
        const response = await fetch("/device_fingerprints", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken
          },
          body: JSON.stringify({ components })
        })

        if (response.ok || response.status === 204) {
          try { localStorage.setItem("gl_fp_hash", hash) } catch {}
        }
      } catch {
        // Silently fail — fingerprinting is non-critical
      }
    } catch {
      // Last resort: try posting partial/empty components, but throttle to avoid spam
      // (if hashing fails, we have no localStorage dedup, so limit to once per hour)
      try {
        const lastFail = localStorage.getItem("gl_fp_failed")
        if (lastFail && Date.now() - parseInt(lastFail) < 3600000) return
        localStorage.setItem("gl_fp_failed", Date.now().toString())
      } catch {}
      try {
        const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
        if (csrfToken) {
          await fetch("/device_fingerprints", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
            body: JSON.stringify({ components: {} })
          })
        }
      } catch {}
    }
  }

  async collectComponents() {
    const components = {}

    // Each component wrapped independently — one failure doesn't kill the rest
    try { components.screen = `${screen.width}x${screen.height}` } catch {}
    try { components.screenDepth = screen.colorDepth } catch {}
    try { components.pixelRatio = window.devicePixelRatio } catch {}
    try { components.platform = navigator.platform } catch {}
    try { components.hardwareConcurrency = navigator.hardwareConcurrency } catch {}
    try { components.maxTouchPoints = navigator.maxTouchPoints } catch {}
    try { components.language = navigator.language } catch {}
    try { components.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone } catch {}

    // High-entropy components — failures expected in some browsers
    try { components.canvas = await this.canvasHash() } catch {}
    try {
      const gl = this.getWebGLContext()
      if (gl) {
        const dbg = gl.getExtension("WEBGL_debug_renderer_info")
        if (dbg) {
          components.webglRenderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
          components.webglVendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)
        }
      }
    } catch {}

    return components
  }

  async canvasHash() {
    try {
      const canvas = document.createElement("canvas")
      canvas.width = 200
      canvas.height = 50
      const ctx = canvas.getContext("2d")
      ctx.textBaseline = "top"
      ctx.font = "14px Arial"
      ctx.fillStyle = "#f60"
      ctx.fillRect(125, 1, 62, 20)
      ctx.fillStyle = "#069"
      ctx.fillText("fingerprint", 2, 15)
      ctx.fillStyle = "rgba(102, 204, 0, 0.7)"
      ctx.fillText("fingerprint", 4, 17)
      return await this.sha256(canvas.toDataURL())
    } catch {
      return null
    }
  }

  getWebGLContext() {
    try {
      const canvas = document.createElement("canvas")
      return canvas.getContext("webgl") || canvas.getContext("experimental-webgl")
    } catch {
      return null
    }
  }

  async sha256(str) {
    const data = new TextEncoder().encode(str)
    const hashBuffer = await crypto.subtle.digest("SHA-256", data)
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("")
  }

  async hashComponents(components) {
    const str = JSON.stringify(Object.entries(components).sort())
    return this.sha256(str)
  }
}
