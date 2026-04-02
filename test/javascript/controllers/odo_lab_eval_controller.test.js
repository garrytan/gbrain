import { describe, it, expect, beforeEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import EvalController from "controllers/odo_lab_eval_controller"

function setupController() {
  document.body.innerHTML = `
    <div id="root" data-controller="odo-lab-eval">
      <div data-odo-lab-eval-target="evalResults" class="lab-eval-results" style="display: none;"></div>
    </div>
  `
  const app = Application.start(document.body)
  app.register("odo-lab-eval", EvalController)
  // Give Stimulus a tick to connect
  return new Promise(resolve => setTimeout(resolve, 10))
}

describe("OdoLabEvalController", () => {
  beforeEach(async () => {
    await setupController()
  })

  describe("showEvalResults", () => {
    it("shows legacy format with flat averages", () => {
      const target = document.querySelector("[data-odo-lab-eval-target='evalResults']")
      const controller = document.querySelector("#root").__stimulusControllerForIdentifier?.("odo-lab-eval")

      // Manually access controller since jsdom Stimulus binding is async
      // Directly test the rendering by calling the method on a fresh instance
      const el = target
      el.style.display = "block"

      // Simulate the data format
      const data = {
        scores: { pg_approval: 0.85, berkeley_reader: 0.72 },
        started_at: "2026-03-10T10:00:00Z",
        completed_at: "2026-03-10T10:05:00Z",
        estimated_cost: 5.00
      }

      // The eval data is stored in the target dataset for connect()
      el.dataset.evalData = JSON.stringify(data)

      // Re-setup to trigger connect parsing
      // Instead, test the rendering method directly
      const instance = new EvalController()
      instance.evalResultsTarget = el
      instance.hasEvalResultsTarget = true
      instance.showEvalResults(data)

      expect(el.innerHTML).toContain("Eval Results")
      expect(el.innerHTML).toContain("85%")
      expect(el.innerHTML).toContain("72%")
      expect(el.innerHTML).toContain("$5")
    })

    it("shows rich format with test cases", () => {
      const el = document.querySelector("[data-odo-lab-eval-target='evalResults']")
      const instance = new EvalController()
      instance.evalResultsTarget = el
      instance.hasEvalResultsTarget = true

      const data = {
        scores: {
          summary: { passed: 3, total: 4, tier: "quick", duration: 120 },
          averages: { pg_approval: 0.80, berkeley_reader: 0.65 },
          test_cases: [
            { title: "Voice consistency", name: "test_voice_consistency", passed: true, scores: { pg_approval: 0.9 }, critiques: {}, failures: [] },
            { title: "Tone match", name: "test_tone_match", passed: true, scores: { pg_approval: 0.8 }, critiques: {}, failures: [] },
            { title: "Clarity", name: "test_clarity", passed: true, scores: { pg_approval: 0.7 }, critiques: {}, failures: [] },
            { title: "Banned phrases", name: "test_banned_phrases", passed: false, scores: { pg_approval: 0.3 }, critiques: { pg_approval: "Used banned phrase" }, failures: ["Found banned phrase: 'in conclusion'"] }
          ]
        }
      }

      instance.showEvalResults(data)

      expect(el.innerHTML).toContain("3/4 passed")
      expect(el.innerHTML).toContain("80%")
      expect(el.innerHTML).toContain("Voice consistency")
      expect(el.innerHTML).toContain("Banned phrases")
      // Failed test should appear with failure message
      expect(el.innerHTML).toContain("in conclusion")
    })

    it("shows baseline deltas when available", () => {
      const el = document.querySelector("[data-odo-lab-eval-target='evalResults']")
      const instance = new EvalController()
      instance.evalResultsTarget = el
      instance.hasEvalResultsTarget = true

      const data = {
        scores: {
          summary: { passed: 2, total: 2 },
          averages: { pg_approval: 0.85 },
          baseline: { pg_approval: { delta: 0.05 } },
          test_cases: [
            { title: "Test A", passed: true, scores: { pg_approval: 0.85 }, critiques: {}, failures: [] },
            { title: "Test B", passed: true, scores: { pg_approval: 0.85 }, critiques: {}, failures: [] }
          ]
        }
      }

      instance.showEvalResults(data)

      expect(el.innerHTML).toContain("vs. baseline")
      expect(el.innerHTML).toContain("+5%")
    })
  })

  describe("renderScoreBars", () => {
    it("renders score bars with correct percentages and colors", () => {
      const instance = new EvalController()
      const html = instance.renderScoreBars({ pg_approval: 0.85, berkeley_reader: 0.45 })

      expect(html).toContain("85%")
      expect(html).toContain("45%")
      // 85% should be green
      expect(html).toContain("#2E7D32")
      // 45% should be red
      expect(html).toContain("#C62828")
    })

    it("renders baseline deltas when provided", () => {
      const instance = new EvalController()
      const html = instance.renderScoreBars(
        { pg_approval: 0.80 },
        { pg_approval: { delta: -0.10 } }
      )

      expect(html).toContain("-10%")
      // Negative delta should be red
      expect(html).toContain("#C62828")
    })

    it("filters non-numeric values", () => {
      const instance = new EvalController()
      const html = instance.renderScoreBars({ pg_approval: 0.80, status: "completed" })

      expect(html).toContain("80%")
      expect(html).not.toContain("completed")
    })
  })

  describe("critique summary rendering", () => {
    it("renders failure analysis with structured format", () => {
      const el = document.querySelector("[data-odo-lab-eval-target='evalResults']")
      const instance = new EvalController()
      instance.evalResultsTarget = el
      instance.hasEvalResultsTarget = true

      const data = {
        scores: {
          summary: { passed: 1, total: 2 },
          averages: { pg_approval: 0.60 },
          test_cases: [
            { title: "Test A", passed: true, scores: {}, critiques: {}, failures: [] },
            { title: "Test B", passed: false, scores: {}, critiques: {}, failures: [] }
          ],
          critique_summary: {
            failure_analysis: [
              { test: "test_banned_phrases", why: "Voice used forbidden words", fixes: ["Remove word X from vocabulary", "Add to banned_phrases list"] }
            ],
            recommendations: ["Tighten voice guide constraints"],
            strengths: ["Good tone consistency"]
          }
        }
      }

      instance.showEvalResults(data)

      expect(el.innerHTML).toContain("Failure Analysis")
      expect(el.innerHTML).toContain("test_banned_phrases")
      expect(el.innerHTML).toContain("Voice used forbidden words")
      expect(el.innerHTML).toContain("Remove word X from vocabulary")
      expect(el.innerHTML).toContain("Voice Prompt Recommendations")
      expect(el.innerHTML).toContain("Tighten voice guide constraints")
      expect(el.innerHTML).toContain("Good tone consistency")
    })
  })
})
