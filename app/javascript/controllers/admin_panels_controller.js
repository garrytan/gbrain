import { Controller } from "@hotwired/stimulus"

// Conductor/VS Code-style resizable admin panels.
// Manages left sidebar + right chat panel: drag-to-resize, snap-to-collapse,
// toggle buttons, localStorage persistence, Cmd+K shortcut.
//
//   ┌──────────┬────────────────────────┬──────────┐
//   │ sidebar  │ handle │    main       │ handle │ chat │
//   │ 64-400px │  6px   │    flex       │  6px   │0-600 │
//   └──────────┴────────────────────────┴──────────┘
//
const PANELS = {
  left: {
    prop: "--admin-sidebar-width",
    min: 120, collapsed: 48, default: 256, max: 400,
    lsWidth: "admin-sidebar-width",
    lsCollapsed: "admin-sidebar-collapsed",
    bodyClass: "admin-sidebar-collapsed",
    collapseIsTrue: true,    // bodyClass present = collapsed
    direction: 1,            // drag right = wider
  },
  right: {
    prop: "--admin-chat-width",
    min: 200, collapsed: 0, default: 400, max: 600,
    lsWidth: "admin-chat-width",
    lsCollapsed: "admin-chat-panel-open",
    bodyClass: "admin-chat-open",
    collapseIsTrue: false,   // bodyClass present = open (inverted)
    direction: -1,           // drag left = wider
    panelSelector: "#adminChatPanel",
    panelClass: "open",
  },
}

export default class extends Controller {
  static targets = ["leftHandle", "rightHandle", "rightToggle"]

  connect() {
    this._mobile = window.matchMedia("(max-width: 767px)").matches
    if (this._mobile) return

    this._restore()

    this._onKeyDown = (e) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        this.toggleRight()
      }
    }
    document.addEventListener("keydown", this._onKeyDown)

    this._onTurboLoad = () => this._restore()
    document.addEventListener("turbo:load", this._onTurboLoad)

    this._onToggleChat = () => this.toggleRight()
    document.addEventListener("admin-chat:toggle", this._onToggleChat)
  }

  disconnect() {
    if (this._onKeyDown) document.removeEventListener("keydown", this._onKeyDown)
    if (this._onTurboLoad) document.removeEventListener("turbo:load", this._onTurboLoad)
    if (this._onToggleChat) document.removeEventListener("admin-chat:toggle", this._onToggleChat)
  }

  // ── Restore state from localStorage ────────────────────────────

  _restore() {
    for (const [side, cfg] of Object.entries(PANELS)) {
      const rawWidth = localStorage.getItem(cfg.lsWidth)
      const rawCollapsed = localStorage.getItem(cfg.lsCollapsed)

      let width = parseInt(rawWidth, 10)
      if (isNaN(width) || (width > cfg.collapsed && width < cfg.min) || width > cfg.max) {
        width = cfg.default
      }

      const isCollapsed = this._isCollapsedFromLS(cfg, rawCollapsed, width)

      if (isCollapsed) {
        width = cfg.collapsed
        this._applyCollapsed(side, true)
      } else {
        this._applyCollapsed(side, false)
      }

      document.documentElement.style.setProperty(cfg.prop, width + "px")
    }
    this._updateRightToggleVisibility()
  }

  _isCollapsedFromLS(cfg, rawCollapsed, width) {
    if (cfg.collapseIsTrue) {
      // Left: "1" = collapsed
      return rawCollapsed === "1" || width <= cfg.collapsed
    } else {
      // Right: "1" = open, so collapsed = not "1"
      return rawCollapsed !== "1"
    }
  }

  // ── Resize (unified left/right handler) ────────────────────────

  startResize(e) {
    if (this._mobile) return

    const side = e.currentTarget.dataset.side
    const cfg = PANELS[side]
    if (!cfg) return

    e.preventDefault()

    const handle = e.currentTarget
    const startX = e.clientX
    const startWidth = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue(cfg.prop)
    ) || cfg.default

    document.body.classList.add("resizing")
    handle.classList.add("active")

    const onMove = (ev) => {
      let newWidth = startWidth + cfg.direction * (ev.clientX - startX)
      if (newWidth < cfg.min) {
        newWidth = cfg.collapsed
        this._applyCollapsed(side, true)
      } else {
        newWidth = Math.min(newWidth, cfg.max)
        this._applyCollapsed(side, false)
      }
      document.documentElement.style.setProperty(cfg.prop, newWidth + "px")
    }

    const onUp = () => {
      document.body.classList.remove("resizing")
      handle.classList.remove("active")
      document.removeEventListener("pointermove", onMove)
      document.removeEventListener("pointerup", onUp)
      document.removeEventListener("pointercancel", onUp)
      this._persist(side)
      this._updateRightToggleVisibility()
    }

    document.addEventListener("pointermove", onMove)
    document.addEventListener("pointerup", onUp)
    document.addEventListener("pointercancel", onUp)
  }

  // ── Toggle buttons ─────────────────────────────────────────────

  toggleLeft() {
    const cfg = PANELS.left
    const isCollapsed = document.body.classList.contains(cfg.bodyClass)

    if (isCollapsed) {
      const stored = parseInt(localStorage.getItem(cfg.lsWidth), 10)
      const width = (stored >= cfg.min && stored <= cfg.max) ? stored : cfg.default
      document.documentElement.style.setProperty(cfg.prop, width + "px")
      this._applyCollapsed("left", false)
    } else {
      // Save current width before collapsing
      const current = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(cfg.prop)
      ) || cfg.default
      localStorage.setItem(cfg.lsWidth, String(Math.round(current)))
      document.documentElement.style.setProperty(cfg.prop, cfg.collapsed + "px")
      this._applyCollapsed("left", true)
    }
    this._persist("left")
  }

  toggleRight() {
    const cfg = PANELS.right
    const isOpen = document.body.classList.contains(cfg.bodyClass)

    if (isOpen) {
      // Save current width before closing
      const current = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(cfg.prop)
      ) || cfg.default
      localStorage.setItem(cfg.lsWidth, String(Math.round(current)))
      document.documentElement.style.setProperty(cfg.prop, cfg.collapsed + "px")
      this._applyCollapsed("right", true)
    } else {
      const stored = parseInt(localStorage.getItem(cfg.lsWidth), 10)
      const width = (stored >= cfg.min && stored <= cfg.max) ? stored : cfg.default
      document.documentElement.style.setProperty(cfg.prop, width + "px")
      this._applyCollapsed("right", false)
    }
    this._persist("right")
    this._updateRightToggleVisibility()
  }

  // ── Internal helpers ───────────────────────────────────────────

  _applyCollapsed(side, collapsed) {
    const cfg = PANELS[side]
    if (cfg.collapseIsTrue) {
      document.body.classList.toggle(cfg.bodyClass, collapsed)
    } else {
      document.body.classList.toggle(cfg.bodyClass, !collapsed)
    }
    if (cfg.panelSelector) {
      const panel = document.querySelector(cfg.panelSelector)
      if (panel) panel.classList.toggle(cfg.panelClass, !collapsed)
    }
  }

  _persist(side) {
    const cfg = PANELS[side]
    const raw = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue(cfg.prop)
    )
    const width = isNaN(raw) ? cfg.default : raw
    const isCollapsed = (width <= cfg.collapsed)

    // Only save width when not collapsed — toggle methods save the pre-collapse
    // width before collapsing, so we must not overwrite it with the collapsed value.
    if (!isCollapsed) {
      localStorage.setItem(cfg.lsWidth, String(Math.round(width)))
    }
    if (cfg.collapseIsTrue) {
      localStorage.setItem(cfg.lsCollapsed, isCollapsed ? "1" : "0")
    } else {
      localStorage.setItem(cfg.lsCollapsed, isCollapsed ? "0" : "1")
    }
  }

  _updateRightToggleVisibility() {
    if (this.hasRightToggleTarget) {
      const isOpen = document.body.classList.contains(PANELS.right.bodyClass)
      this.rightToggleTarget.style.display = isOpen ? "none" : ""
    }
  }
}
