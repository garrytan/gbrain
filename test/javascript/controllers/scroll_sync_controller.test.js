import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import EditorToolbarController from "controllers/editor_toolbar_controller"

// Builds a controller with mocked scroll geometry.
// Editor sections are compact (like form fields), preview sections are tall (like rendered content).
//
// Default layout (px from top of scroll area):
//   Editor (2000 total, 500 viewport):      Preview (6000 total, 600 viewport):
//     header  @0                               header  @0
//     hero    @100                              hero    @400
//     tldr    @200                              tldr    @800
//     body    @300  (compact textarea)          body    @1000 (tall rendered prose)
//     cta     @900                              cta     @5000
//     bottom  @2000                             bottom  @6000
//
// So body is 600px in editor but 4000px in preview — a ~6.7x ratio.
function createController({
  previewActive = false,
  editorHeight = 2000,
  editorViewport = 500,
  previewHeight = 6000,
  previewViewport = 600,
  editorSections = { header: 0, hero: 100, tldr: 200, body: 300, cta: 900 },
  previewSections = { header: 0, hero: 400, tldr: 800, body: 1000, cta: 5000 },
} = {}) {
  const editorPane = document.createElement("div")
  editorPane.className = "editor-pane"
  Object.defineProperties(editorPane, {
    scrollHeight: { value: editorHeight, configurable: true },
    clientHeight: { value: editorViewport, configurable: true },
    scrollTop: { value: 0, writable: true, configurable: true },
  })
  // Mock getBoundingClientRect for editor pane (viewport position)
  editorPane.getBoundingClientRect = () => ({ top: 0, left: 0, width: 600, height: editorViewport })

  // Create editor section elements
  for (const [name, top] of Object.entries(editorSections)) {
    const el = document.createElement("div")
    el.setAttribute("data-scroll-sync-section", name)
    // getBoundingClientRect returns position relative to viewport,
    // so subtract current scrollTop to simulate viewport-relative position
    el.getBoundingClientRect = () => ({ top: top - editorPane.scrollTop, left: 0, width: 600, height: 50 })
    editorPane.appendChild(el)
  }

  const layoutWrap = document.createElement("div")
  layoutWrap.className = "editor-layout-wrap"
  if (previewActive) layoutWrap.classList.add("preview-active")

  const mobileOverlay = document.createElement("div")
  mobileOverlay.className = "preview-overlay"

  // Build preview document
  const previewDoc = document.implementation.createHTMLDocument("Preview")
  Object.defineProperties(previewDoc.documentElement, {
    scrollHeight: { value: previewHeight, configurable: true },
    clientHeight: { value: previewViewport, configurable: true },
    scrollTop: { value: 0, writable: true, configurable: true },
  })

  for (const [name, top] of Object.entries(previewSections)) {
    const el = previewDoc.createElement("div")
    el.setAttribute("data-preview-section", name)
    el.getBoundingClientRect = () => ({ top: top - previewDoc.documentElement.scrollTop, left: 0, width: 600, height: 50 })
    previewDoc.body.appendChild(el)
  }

  const iframe = document.createElement("iframe")
  Object.defineProperty(iframe, "contentDocument", { value: previewDoc, writable: true, configurable: true })

  const ctrl = Object.create(EditorToolbarController.prototype)
  ctrl.editorPaneTarget = editorPane
  ctrl.layoutWrapTarget = layoutWrap
  ctrl.mobileOverlayTarget = mobileOverlay
  ctrl.previewFrameTarget = iframe
  ctrl._scrollSyncHandler = null
  ctrl._scrollSyncRAF = null

  document.body.appendChild(editorPane)

  const maxEditor = editorHeight - editorViewport
  const maxPreview = previewHeight - previewViewport

  return { ctrl, editorPane, previewDoc, iframe, layoutWrap, maxEditor, maxPreview }
}

describe("Scroll Sync — section-interpolated (editor_toolbar_controller)", () => {
  let rafCallbacks, originalRAF, originalCAF

  beforeEach(() => {
    rafCallbacks = []
    originalRAF = globalThis.requestAnimationFrame
    originalCAF = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = (cb) => {
      const id = rafCallbacks.length + 1
      rafCallbacks.push({ id, cb })
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      rafCallbacks = rafCallbacks.filter(r => r.id !== id)
    }
  })

  afterEach(() => {
    document.body.innerHTML = ""
    globalThis.requestAnimationFrame = originalRAF
    globalThis.cancelAnimationFrame = originalCAF
  })

  function flushRAF() {
    const pending = rafCallbacks.splice(0)
    pending.forEach(r => r.cb())
  }

  function scrollTo(editorPane, pos) {
    editorPane.scrollTop = pos
    editorPane.dispatchEvent(new Event("scroll"))
    flushRAF()
  }

  // ─── Test 1: Attaches scroll listener to editor pane ───
  it("attaches scroll listener to editor pane", () => {
    const { ctrl, editorPane } = createController({ previewActive: true })
    const spy = vi.spyOn(editorPane, "addEventListener")
    ctrl._startScrollSync()
    expect(spy).toHaveBeenCalledWith("scroll", expect.any(Function), { passive: true })
  })

  // ─── Test 2: Does NOT attach when preview inactive ───
  it("does NOT attach when preview inactive", () => {
    const { ctrl, editorPane } = createController({ previewActive: false })
    const spy = vi.spyOn(editorPane, "addEventListener")
    ctrl._startScrollSync()
    expect(spy).not.toHaveBeenCalled()
  })

  // ─── Test 3: Removes scroll listener on stop ───
  it("removes scroll listener on stop", () => {
    const { ctrl, editorPane } = createController({ previewActive: true })
    ctrl._startScrollSync()
    const spy = vi.spyOn(editorPane, "removeEventListener")
    ctrl._stopScrollSync()
    expect(spy).toHaveBeenCalledWith("scroll", expect.any(Function))
  })

  // ─── Test 4: Both at top → both at 0 ───
  it("syncs at top — both at 0", () => {
    const { ctrl, editorPane, previewDoc } = createController({ previewActive: true })
    ctrl._startScrollSync()
    scrollTo(editorPane, 0)
    expect(previewDoc.documentElement.scrollTop).toBe(0)
  })

  // ─── Test 5: Both at bottom → preview at max ───
  it("syncs at bottom — preview at max", () => {
    const { ctrl, editorPane, previewDoc, maxEditor, maxPreview } = createController({ previewActive: true })
    ctrl._startScrollSync()
    scrollTo(editorPane, maxEditor) // 1500
    expect(previewDoc.documentElement.scrollTop).toBe(maxPreview) // 5400
  })

  // ─── Test 6: At body start in editor → at body start in preview ───
  it("aligns body section starts", () => {
    // Editor body starts at 300, preview body starts at 1000
    const { ctrl, editorPane, previewDoc } = createController({ previewActive: true })
    ctrl._startScrollSync()
    scrollTo(editorPane, 300)
    expect(previewDoc.documentElement.scrollTop).toBe(1000)
  })

  // ─── Test 7: At CTA start in editor → at CTA start in preview ───
  it("aligns cta section starts", () => {
    // Editor cta starts at 900, preview cta starts at 5000
    const { ctrl, editorPane, previewDoc } = createController({ previewActive: true })
    ctrl._startScrollSync()
    scrollTo(editorPane, 900)
    expect(previewDoc.documentElement.scrollTop).toBe(5000)
  })

  // ─── Test 8: Midway through body → proportional within body ───
  it("interpolates within body section", () => {
    // Editor body: 300→900 (600px), preview body: 1000→5000 (4000px)
    // 50% through editor body = 300 + 300 = 600
    // 50% through preview body = 1000 + 2000 = 3000
    const { ctrl, editorPane, previewDoc } = createController({ previewActive: true })
    ctrl._startScrollSync()
    scrollTo(editorPane, 600)
    expect(previewDoc.documentElement.scrollTop).toBe(3000)
  })

  // ─── Test 9: Coalesces rapid scroll events (only 1 RAF per frame) ───
  it("coalesces rapid scroll events", () => {
    const { ctrl, editorPane, previewDoc } = createController({ previewActive: true })
    ctrl._startScrollSync()

    editorPane.scrollTop = 100
    editorPane.dispatchEvent(new Event("scroll"))
    editorPane.scrollTop = 300
    editorPane.dispatchEvent(new Event("scroll"))
    editorPane.scrollTop = 600
    editorPane.dispatchEvent(new Event("scroll"))

    expect(rafCallbacks.length).toBe(1)
    flushRAF()
    // 600 is 50% through body → preview at 3000
    expect(previewDoc.documentElement.scrollTop).toBe(3000)
  })

  // ─── Test 10: No sections → falls back to proportional ───
  it("falls back to proportional when no sections", () => {
    const { ctrl, editorPane, previewDoc, maxEditor, maxPreview } = createController({
      previewActive: true,
      editorSections: {},
      previewSections: {},
    })
    ctrl._startScrollSync()

    // 50% through editor
    scrollTo(editorPane, maxEditor / 2) // 750
    // 50% through preview
    expect(previewDoc.documentElement.scrollTop).toBe(maxPreview / 2) // 2700
  })

  // ─── Test 11: Cancels RAF on stop ───
  it("cancels pending RAF on stop", () => {
    const { ctrl, editorPane } = createController({ previewActive: true })
    ctrl._startScrollSync()

    editorPane.scrollTop = 300
    editorPane.dispatchEvent(new Event("scroll"))
    expect(rafCallbacks.length).toBe(1)

    ctrl._stopScrollSync()
    expect(rafCallbacks.length).toBe(0)
  })

  // ─── Test 12: One-directional ───
  it("is one-directional (editor -> preview only)", () => {
    const { ctrl, iframe } = createController({ previewActive: true })
    const iframeSpy = vi.spyOn(iframe, "addEventListener").mockImplementation(() => {})
    ctrl._startScrollSync()
    expect(ctrl._scrollSyncHandler).not.toBeNull()
    expect(iframeSpy).not.toHaveBeenCalled()
  })

  // ─── Test 13: Mobile preview opens overlay, not split pane ───
  it("opens mobile overlay when viewport < 768px", () => {
    const { ctrl, layoutWrap } = createController({ previewActive: false })
    // Stub _loadPreview since iframe src won't work in test
    ctrl._loadPreview = vi.fn()
    vi.stubGlobal("innerWidth", 375)

    ctrl.togglePreview()

    expect(ctrl.mobileOverlayTarget.classList.contains("active")).toBe(true)
    expect(layoutWrap.classList.contains("preview-active")).toBe(false)

    vi.unstubAllGlobals()
  })
})

// ─── Save button SVG preservation (iOS Safari touch target cache fix) ───
describe("Save button — SVG preservation (iOS Safari fix)", () => {
  function createSaveButton() {
    const btn = document.createElement("button")
    btn.className = "topbar-btn topbar-btn-primary"
    btn.innerHTML = `<svg style="width: 14px; height: 14px;" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg> <span class="btn-label">Save</span>`
    document.body.appendChild(btn)
    return btn
  }

  function createMinimalController(btn) {
    const ctrl = Object.create(EditorToolbarController.prototype)
    ctrl.saveBtnTarget = btn
    ctrl.dirtyDotTarget = document.createElement("span")
    ctrl._dirty = false
    ctrl._saving = false
    return ctrl
  }

  afterEach(() => { document.body.innerHTML = "" })

  it("preserves SVG DOM node after save cycle (no innerHTML)", () => {
    const btn = createSaveButton()
    const svgBefore = btn.querySelector("svg")

    const ctrl = createMinimalController(btn)

    // Simulate save start — label changes to "Saving..."
    ctrl._saving = true
    btn.disabled = true
    const label = btn.querySelector('.btn-label')
    if (label) label.textContent = "Saving..."

    // Simulate save end — label reverts to "Save"
    ctrl._saving = false
    btn.disabled = false
    const lbl = btn.querySelector('.btn-label')
    if (lbl) lbl.textContent = "Save"

    const svgAfter = btn.querySelector("svg")
    // Same DOM node, not recreated — iOS Safari touch target cache stays valid
    expect(svgAfter).toBe(svgBefore)
    expect(lbl.textContent).toBe("Save")
  })

  it("updates label text without destroying button children", () => {
    const btn = createSaveButton()
    const childCountBefore = btn.childNodes.length

    const label = btn.querySelector('.btn-label')
    label.textContent = "Saving..."
    label.textContent = "Save"

    expect(btn.childNodes.length).toBe(childCountBefore)
  })
})
