import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import AiImageController from "controllers/ai_image_controller"

function buildHTML() {
  return `
    <meta name="csrf-token" content="test-token">
    <div data-controller="ai-image"
         data-ai-image-concepts-url-value="/admin/posts/1/generate_image_concepts"
         data-ai-image-concept-status-url-value="/admin/posts/1/concept_generation_status"
         data-ai-image-generate-url-value="/admin/posts/1/generate_image"
         data-ai-image-status-url-value="/admin/posts/1/media_status?media_id=MEDIA_ID"
         data-ai-image-render-card-url-value="/admin/posts/1/render_media_card/MEDIA_ID"
         data-ai-image-post-id-value="1">
      <button data-ai-image-target="button">Generate Image</button>

      <dialog data-ai-image-target="modal">
        <div data-ai-image-target="modalTitle">Generate Image with AI</div>
        <div data-ai-image-target="sectionPreview" style="display: none;"></div>
        <div data-ai-image-target="errorContainer" style="display: none;"></div>
        <div data-ai-image-target="progressContainer" style="display: none;">
          <div data-ai-image-target="progressText"></div>
          <div data-ai-image-target="elapsed"></div>
        </div>

        <div data-ai-image-target="customPromptSection" style="display: none;">
          <textarea data-ai-image-target="customTextarea" rows="2"></textarea>
          <button data-ai-image-target="customGenerateBtn" disabled style="opacity: 0.5;">Generate</button>
          <div data-ai-image-target="customProgressContainer" style="display: none;"></div>
        </div>

        <div data-ai-image-target="divider" style="display: none;"></div>

        <div data-ai-image-target="aiConceptsSection" style="display: none;">
          <div data-ai-image-target="conceptsLoading" style="display: none;"></div>
          <div data-ai-image-target="conceptsContainer" style="display: none;"></div>
          <button data-ai-image-target="generateBtn" disabled style="display: none; opacity: 0.5;">Generate Selected (0)</button>
        </div>
      </dialog>
    </div>
  `
}

describe("AiImageController", () => {
  let application, controller, el

  beforeEach(async () => {
    document.body.innerHTML = buildHTML()
    // Stub dialog methods (jsdom doesn't implement HTMLDialogElement)
    const dialog = document.querySelector("dialog")
    dialog.showModal = vi.fn()
    dialog.close = vi.fn()

    application = Application.start()
    application.register("ai-image", AiImageController)

    // Wait for Stimulus to connect
    await new Promise(r => setTimeout(r, 10))

    el = document.querySelector("[data-controller='ai-image']")
    controller = application.getControllerForElementAndIdentifier(el, "ai-image")
  })

  afterEach(() => {
    application.stop()
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  })

  // ─── Custom Generate button enable/disable ───

  describe("custom Generate button", () => {
    it("is disabled when textarea is empty", () => {
      controller._showInitialLayout()
      const btn = el.querySelector("[data-ai-image-target='customGenerateBtn']")
      expect(btn.disabled).toBe(true)
      expect(btn.style.opacity).toBe("0.5")
    })

    it("enables when textarea has text", () => {
      controller._showInitialLayout()
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")
      textarea.value = "A golden key melting on marble"
      textarea.dispatchEvent(new Event("input", { bubbles: true }))

      const btn = el.querySelector("[data-ai-image-target='customGenerateBtn']")
      expect(btn.disabled).toBe(false)
      expect(btn.style.opacity).toBe("1")
    })

    it("disables again when textarea is cleared", () => {
      controller._showInitialLayout()
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")

      textarea.value = "some text"
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      expect(el.querySelector("[data-ai-image-target='customGenerateBtn']").disabled).toBe(false)

      textarea.value = ""
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      expect(el.querySelector("[data-ai-image-target='customGenerateBtn']").disabled).toBe(true)
    })
  })

  // ─── generateCustom() ───

  describe("generateCustom", () => {
    it("creates a ParallelGenerator with the textarea text", () => {
      controller._showInitialLayout()
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")
      textarea.value = "A massive brass bell in an overgrown field"

      // Mock fetch to avoid real network calls
      global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ media_id: 42, caption_cache_key: "k1" }), { status: 200 }))

      controller.generateCustom()

      expect(controller.generator).not.toBeNull()
      expect(controller._customGenerating).toBe(true)
      // Generator should have one concept entry
      expect(controller.generator.states.size).toBe(1)
      expect(controller.generator.states.has("A massive brass bell in an overgrown field")).toBe(true)
    })

    it("passes sectionText when in section mode", () => {
      controller._showInitialLayout()
      controller.sectionText = "The housing crisis deepens"
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")
      textarea.value = "A crumbling foundation"

      global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ media_id: 42 }), { status: 200 }))

      controller.generateCustom()

      // Verify the POST body includes section_text
      const fetchCall = global.fetch.mock.calls[0]
      const body = JSON.parse(fetchCall[1].body)
      expect(body.section_text).toBe("The housing crisis deepens")
    })

    it("does nothing when textarea is empty", () => {
      controller._showInitialLayout()
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")
      textarea.value = "  "

      controller.generateCustom()

      expect(controller.generator).toBeNull()
      expect(controller._customGenerating).toBe(false)
    })
  })

  // ─── Mutual exclusion ───

  describe("mutual exclusion", () => {
    it("grays out AI concepts section during custom generation", () => {
      controller._showInitialLayout()
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")
      textarea.value = "A concept"

      global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ media_id: 42 }), { status: 200 }))

      controller.generateCustom()

      const aiSection = el.querySelector("[data-ai-image-target='aiConceptsSection']")
      expect(aiSection.style.opacity).toBe("0.4")
      expect(aiSection.style.pointerEvents).toBe("none")
    })

    it("grays out custom section during concept generation", () => {
      controller._showInitialLayout()
      // Simulate concepts loaded and selected
      controller.showConcepts(["Concept A", "Concept B"])
      controller.selectedConcepts.add("Concept A")

      global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ media_id: 42 }), { status: 200 }))

      controller.generateSelected()

      const customSection = el.querySelector("[data-ai-image-target='customPromptSection']")
      expect(customSection.style.opacity).toBe("0.4")
      expect(customSection.style.pointerEvents).toBe("none")
    })

    it("_isGenerating() prevents simultaneous generation", () => {
      controller._showInitialLayout()
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")
      textarea.value = "First concept"

      global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ media_id: 42 }), { status: 200 }))

      controller.generateCustom()
      expect(controller._isGenerating()).toBe(true)

      // Second generateCustom should be a no-op
      textarea.value = "Second concept"
      const generatorBefore = controller.generator
      controller.generateCustom()
      expect(controller.generator).toBe(generatorBefore) // Same generator, not replaced
    })
  })

  // ─── Concept error handling ───

  describe("concepts error", () => {
    it("shows inline error while custom textarea stays functional", () => {
      controller._showInitialLayout()

      controller._showConceptsError("Model timeout")

      // Error shows in concepts area
      const conceptsContainer = el.querySelector("[data-ai-image-target='conceptsContainer']")
      expect(conceptsContainer.style.display).toBe("block")
      expect(conceptsContainer.textContent).toContain("Could not load AI suggestions")
      expect(conceptsContainer.textContent).toContain("Model timeout")

      // Loading indicator hidden
      const loading = el.querySelector("[data-ai-image-target='conceptsLoading']")
      expect(loading.style.display).toBe("none")

      // Custom textarea still works
      const customSection = el.querySelector("[data-ai-image-target='customPromptSection']")
      expect(customSection.style.display).toBe("block")
      const textarea = el.querySelector("[data-ai-image-target='customTextarea']")
      expect(textarea.readOnly).toBe(false)
    })
  })

  // ─── Initial layout ───

  describe("_showInitialLayout", () => {
    it("shows custom prompt section, divider, and concepts loading", () => {
      controller._showInitialLayout()

      expect(el.querySelector("[data-ai-image-target='customPromptSection']").style.display).toBe("block")
      expect(el.querySelector("[data-ai-image-target='divider']").style.display).toBe("block")
      expect(el.querySelector("[data-ai-image-target='aiConceptsSection']").style.display).toBe("block")
      expect(el.querySelector("[data-ai-image-target='conceptsLoading']").style.display).toBe("flex")
      expect(el.querySelector("[data-ai-image-target='progressContainer']").style.display).toBe("none")
    })
  })
})
