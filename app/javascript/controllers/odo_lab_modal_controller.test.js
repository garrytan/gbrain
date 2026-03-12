import { describe, it, expect, vi, beforeEach } from "vitest"
import ModalController from "./odo_lab_modal_controller"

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

  const instance = new ModalController()
  instance.sampleModalTarget = sampleModal
  instance.evalModalTarget = evalModal
  instance.channelSelectTarget = channelSelect
  instance.targetUserRowTarget = targetUserRow
  instance.hasSampleModalTarget = true
  instance.hasEvalModalTarget = true
  instance.hasChannelSelectTarget = true
  instance.hasTargetUserRowTarget = true

  return { instance, sampleModal, evalModal, channelSelect, targetUserRow }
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
})
