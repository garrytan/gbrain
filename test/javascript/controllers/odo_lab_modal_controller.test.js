import { describe, it, expect, vi, beforeEach } from "vitest"
import ModalController from "controllers/odo_lab_modal_controller"

function createModalController() {
  // Create sample modal with form fields
  const sampleModal = document.createElement("dialog")
  sampleModal.innerHTML = `
    <select name="channel"><option value="post">Post</option><option value="digest">Digest</option><option value="reply">Reply</option><option value="welcome">Welcome</option></select>
    <select name="voice_id"><option value="1">Voice 1</option><option value="2">Voice 2</option></select>
    <select name="context_id"><option value="">None</option><option value="10">Context A</option></select>
    <textarea name="concept"></textarea>
    <input type="radio" name="model_tier" value="fast">
    <input type="radio" name="model_tier" value="standard" checked>
    <input type="radio" name="model_tier" value="full">
  `
  sampleModal.showModal = vi.fn()
  sampleModal.close = vi.fn()

  // Create eval modal
  const evalModal = document.createElement("dialog")
  evalModal.innerHTML = `
    <select name="voice_id"><option value="1">Voice 1</option><option value="2">Voice 2</option></select>
    <select name="eval_suite"><option value="post_generation">Post Generation</option></select>
    <input type="radio" name="eval_tier" value="quick" checked>
    <input type="radio" name="eval_tier" value="lfg">
  `
  evalModal.showModal = vi.fn()
  evalModal.close = vi.fn()

  // Channel select and target user row
  const channelSelect = sampleModal.querySelector("[name='channel']")
  const targetUserRow = document.createElement("div")
  targetUserRow.style.display = "none"

  // Context select with options matching production ERB output (data-slug for matching)
  const contextSelect = document.createElement("select")
  contextSelect.innerHTML = `
    <option value="">-- Select context --</option>
    <option value="1" data-slug="expose_accountability">Exposé / Accountability (Global)</option>
    <option value="2" data-slug="data_demolition">Data Demolition (Global)</option>
    <option value="3" data-slug="character_study">Character Study (Global)</option>
    <option value="4" data-slug="tech_vision">Tech Vision (Global)</option>
    <option value="5" data-slug="community_defense">Community Defense (Global)</option>
    <option value="6" data-slug="satire_creative">Satire / Creative (Global)</option>
    <option value="7" data-slug="profile_piece">Profile Piece (Global)</option>
    <option value="8" data-slug="policy_argument">Policy Argument (Global)</option>
  `

  // Wrapper element that contains the concept textarea (used by suggestContext)
  const wrapper = document.createElement("div")
  wrapper.appendChild(sampleModal)
  wrapper.appendChild(contextSelect)

  const instance = new ModalController()
  Object.defineProperty(instance, "element", { value: wrapper, writable: true })
  instance.sampleModalTarget = sampleModal
  instance.evalModalTarget = evalModal
  instance.channelSelectTarget = channelSelect
  instance.targetUserRowTarget = targetUserRow
  instance.contextSelectTarget = contextSelect
  instance.hasSampleModalTarget = true
  instance.hasEvalModalTarget = true
  instance.hasChannelSelectTarget = true
  instance.hasTargetUserRowTarget = true
  instance.hasContextSelectTarget = true

  return { instance, sampleModal, evalModal, channelSelect, targetUserRow, contextSelect }
}

describe("OdoLabModalController", () => {
  describe("open/close", () => {
    it("opens sample modal via showModal()", () => {
      const { instance, sampleModal } = createModalController()
      instance.openSampleModal()
      expect(sampleModal.showModal).toHaveBeenCalled()
    })

    it("closes sample modal via close()", () => {
      const { instance, sampleModal } = createModalController()
      instance.closeSampleModal()
      expect(sampleModal.close).toHaveBeenCalled()
    })

    it("opens eval modal via showModal()", () => {
      const { instance, evalModal } = createModalController()
      instance.openEvalModal()
      expect(evalModal.showModal).toHaveBeenCalled()
    })
  })

  describe("prefillSampleModal", () => {
    it("sets form values from dataset", () => {
      const { instance, sampleModal } = createModalController()
      instance.prefillSampleModal({
        channel: "digest",
        voiceId: "2",
        contextId: "10",
        concept: "Test concept"
      })

      expect(sampleModal.querySelector("[name='channel']").value).toBe("digest")
      expect(sampleModal.querySelector("[name='voice_id']").value).toBe("2")
      expect(sampleModal.querySelector("[name='context_id']").value).toBe("10")
      expect(sampleModal.querySelector("[name='concept']").value).toBe("Test concept")
    })

    it("sets model tier radio button", () => {
      const { instance, sampleModal } = createModalController()
      instance.prefillSampleModal({ modelTier: "full" })

      const fullRadio = sampleModal.querySelector("input[name='model_tier'][value='full']")
      expect(fullRadio.checked).toBe(true)
    })
  })

  describe("prefillEvalModal", () => {
    it("sets voice and suite", () => {
      const { instance, evalModal } = createModalController()
      instance.prefillEvalModal({ voiceId: "2", evalSuite: "post_generation" })

      expect(evalModal.querySelector("[name='voice_id']").value).toBe("2")
      expect(evalModal.querySelector("[name='eval_suite']").value).toBe("post_generation")
    })

    it("sets eval tier radio", () => {
      const { instance, evalModal } = createModalController()
      instance.prefillEvalModal({ evalTier: "lfg" })

      const lfgRadio = evalModal.querySelector("input[name='eval_tier'][value='lfg']")
      expect(lfgRadio.checked).toBe(true)
    })
  })

  describe("toggleTargetUser", () => {
    it("shows target user row for email channels", () => {
      const { instance, channelSelect, targetUserRow } = createModalController()
      channelSelect.value = "digest"
      instance.toggleTargetUser()
      expect(targetUserRow.style.display).toBe("block")
    })

    it("hides target user row for post channel", () => {
      const { instance, channelSelect, targetUserRow } = createModalController()
      channelSelect.value = "post"
      instance.toggleTargetUser()
      expect(targetUserRow.style.display).toBe("none")
    })

    it("shows for reply and welcome channels", () => {
      const { instance, channelSelect, targetUserRow } = createModalController()

      channelSelect.value = "reply"
      instance.toggleTargetUser()
      expect(targetUserRow.style.display).toBe("block")

      channelSelect.value = "welcome"
      instance.toggleTargetUser()
      expect(targetUserRow.style.display).toBe("block")
    })
  })

  describe("cloneRun", () => {
    it("prefills sample modal and opens it for sample run type", () => {
      const { instance, sampleModal } = createModalController()

      const item = document.createElement("div")
      item.dataset.runType = "sample"
      item.dataset.channel = "post"
      item.dataset.voiceId = "2"
      const btn = document.createElement("button")
      item.appendChild(btn)

      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: btn }
      instance.cloneRun(event)

      expect(event.preventDefault).toHaveBeenCalled()
      expect(sampleModal.showModal).toHaveBeenCalled()
    })

    it("prefills eval modal and opens it for eval run type", () => {
      const { instance, evalModal } = createModalController()

      const item = document.createElement("div")
      item.dataset.runType = "eval"
      item.dataset.voiceId = "2"
      item.dataset.evalSuite = "post_generation"
      const btn = document.createElement("button")
      item.appendChild(btn)

      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: btn }
      instance.cloneRun(event)

      expect(evalModal.showModal).toHaveBeenCalled()
    })
  })

  describe("suggestContext", () => {
    it("suggests expose_accountability for money/fraud keywords", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "Follow the money on this $500M fraud"
      instance.suggestContext()
      expect(contextSelect.value).toBe("1") // Expose Accountability
    })

    it("suggests data_demolition for data/percent keywords", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "The numbers jumped 45% this quarter"
      instance.suggestContext()
      expect(contextSelect.value).toBe("2") // Data Demolition
    })

    it("suggests tech_vision for technology keywords", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "Karpathy's new AI framework changes everything"
      instance.suggestContext()
      expect(contextSelect.value).toBe("4") // Tech Vision
    })

    it("suggests community_defense for identity/community keywords", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "An immigrant manifesto about identity and belonging"
      instance.suggestContext()
      expect(contextSelect.value).toBe("5") // Community Defense
    })

    it("suggests satire_creative for humor keywords", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "A modest proposal for absurd satire"
      instance.suggestContext()
      expect(contextSelect.value).toBe("6") // Satire Creative
    })

    it("suggests policy_argument for legislation keywords", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "This zoning reform bill needs support"
      instance.suggestContext()
      expect(contextSelect.value).toBe("8") // Policy Argument
    })

    it("does not override a manual selection", () => {
      const { instance, contextSelect } = createModalController()
      contextSelect.value = "7" // User already picked Profile Piece
      instance.element.querySelector("[name='concept']").value = "Follow the $500M fraud trail"
      instance.suggestContext()
      expect(contextSelect.value).toBe("7") // Unchanged
    })

    it("does nothing for short concept text", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "Hi"
      instance.suggestContext()
      expect(contextSelect.value).toBe("") // Still empty
    })

    it("does nothing when no keywords match", () => {
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "Something completely unrelated to any category"
      instance.suggestContext()
      expect(contextSelect.value).toBe("") // Still empty
    })

    it("applies visual hint on suggestion", () => {
      vi.useFakeTimers()
      const { instance, contextSelect } = createModalController()
      instance.element.querySelector("[name='concept']").value = "A corruption investigation audit"
      instance.suggestContext()
      expect(contextSelect.style.borderColor).toBe("var(--sky)")
      vi.advanceTimersByTime(2000)
      expect(contextSelect.style.borderColor).toBe("")
      vi.useRealTimers()
    })
  })
})
