import { describe, it, expect } from "vitest"
import { normalize, wordTrigrams, containmentSimilarity, detectCopyPaste, COPY_PASTE_MESSAGE } from "lib/copy_paste_detector"

// ── Garry's example answers (same as Membership::EXAMPLE_ANSWERS) ──

const GREW_UP_EXAMPLE = "I grew up in Fremont, the child of working class Chinese American immigrants. They struggled and I wanted to give my parents and brother a home. I learned to make web pages, got a job, and helped my parents buy the home they live in now. It taught me tech is something that can create prosperity, and now I live in San Francisco, the city where I learned to code and started my first startup. I want prosperity for everyone."

const MOST_BROKEN_EXAMPLE = "San Francisco makes it nearly impossible to build new housing. A single permit can take years and cost hundreds of thousands of dollars before you even break ground. Meanwhile rents keep climbing and young people and families keep leaving. The permitting system is broken and the people who benefit from scarcity have no incentive to fix it."

const CIVIC_ANGER_EXAMPLE = "When Asian elders like Vicha Ratanapakdee were shoved, robbed, even killed on our streets, and DA Chesa Boudin's approach left our communities feeling unprotected, I was furious for our grandparents and our kids. At the same time, San Francisco removed algebra from middle schools, shutting our children out of opportunities in a city built on math and engineering. That's why we rolled up our sleeves and helped recall both the DA and school board — because our elders deserve safety and our children deserve a real education."

// ── Helper to create a mock essay div with data-example-text ──

function mockEssayDiv(exampleText) {
  const div = document.createElement("div")
  if (exampleText !== undefined) {
    div.setAttribute("data-example-text", exampleText)
  }
  return div
}

// ── normalize ──

describe("normalize", () => {
  it("lowercases and strips punctuation", () => {
    expect(normalize("Hello, World!")).toBe("hello world")
  })

  it("collapses whitespace", () => {
    expect(normalize("  multiple   spaces  here  ")).toBe("multiple spaces here")
  })

  it("handles em dashes and special characters", () => {
    expect(normalize("safety — proof you can")).toBe("safety proof you can")
  })
})

// ── wordTrigrams ──

describe("wordTrigrams", () => {
  it("returns empty set for fewer than 3 words", () => {
    expect(wordTrigrams("just two").size).toBe(0)
    expect(wordTrigrams("one").size).toBe(0)
    expect(wordTrigrams("").size).toBe(0)
  })

  it("returns correct trigrams for exactly 3 words", () => {
    const result = wordTrigrams("one two three")
    expect(result.size).toBe(1)
    expect(result.has("one two three")).toBe(true)
  })

  it("returns correct trigrams for longer text", () => {
    const result = wordTrigrams("one two three four five")
    expect(result.size).toBe(3)
    expect(result.has("one two three")).toBe(true)
    expect(result.has("two three four")).toBe(true)
    expect(result.has("three four five")).toBe(true)
  })

  it("normalizes before computing trigrams", () => {
    const result = wordTrigrams("Hello, World! Test.")
    expect(result.has("hello world test")).toBe(true)
  })
})

// ── containmentSimilarity ──

describe("containmentSimilarity", () => {
  it("returns 0 for empty sets", () => {
    expect(containmentSimilarity(new Set(), new Set())).toBe(0)
    expect(containmentSimilarity(new Set(["a"]), new Set())).toBe(0)
    expect(containmentSimilarity(new Set(), new Set(["a"]))).toBe(0)
  })

  it("returns 1 when all of setA is in setB", () => {
    const a = new Set(["a b c"])
    const b = new Set(["a b c", "x y z"])
    expect(containmentSimilarity(a, b)).toBe(1)
  })

  it("returns 0 for disjoint sets", () => {
    const a = new Set(["a b c"])
    const b = new Set(["x y z"])
    expect(containmentSimilarity(a, b)).toBe(0)
  })

  it("returns fraction of setA contained in setB", () => {
    const a = new Set(["a b c", "b c d"])
    const b = new Set(["a b c", "x y z"])
    // 1 of 2 items in a are in b
    expect(containmentSimilarity(a, b)).toBeCloseTo(0.5)
  })
})

// ── detectCopyPaste ──

describe("detectCopyPaste", () => {
  it("blocks exact copy of example answer", () => {
    const div = mockEssayDiv(GREW_UP_EXAMPLE)
    const result = detectCopyPaste(div, GREW_UP_EXAMPLE)
    expect(result.blocked).toBe(true)
    expect(result.similarity).toBeGreaterThan(0.9)
  })

  it("blocks partial copy (2+ sentences from example)", () => {
    const div = mockEssayDiv(MOST_BROKEN_EXAMPLE)
    // Take first 2 sentences
    const partial = "San Francisco makes it nearly impossible to build new housing. A single permit can take years and cost hundreds of thousands of dollars before you even break ground."
    const result = detectCopyPaste(div, partial)
    expect(result.blocked).toBe(true)
    expect(result.similarity).toBeGreaterThan(0.5)
  })

  it("blocks even a single sentence pasted from the example", () => {
    const div = mockEssayDiv(GREW_UP_EXAMPLE)
    // First sentence only + filler ("I really did.")
    const oneSentenceCopy = "I grew up in Fremont, the child of working class Chinese American immigrants. I really did."
    const result = detectCopyPaste(div, oneSentenceCopy)
    expect(result.blocked).toBe(true)
    expect(result.similarity).toBeGreaterThan(0.5)
  })

  it("blocks first sentence copied from a long example", () => {
    const div = mockEssayDiv(CIVIC_ANGER_EXAMPLE)
    // First sentence from a ~90 word example
    const firstSentence = "When Asian elders like Vicha Ratanapakdee were shoved, robbed, even killed on our streets, and DA Chesa Boudin's approach left our communities feeling unprotected."
    const result = detectCopyPaste(div, firstSentence)
    expect(result.blocked).toBe(true)
    expect(result.similarity).toBeGreaterThan(0.5)
  })

  it("does not block original text about the same topic", () => {
    const div = mockEssayDiv(GREW_UP_EXAMPLE)
    const original = "I was born and raised in Fremont, California. My parents came from China and worked hard to build a life here. Growing up in the Bay Area taught me that technology can be a force for good, and I want to see more of that in our communities."
    const result = detectCopyPaste(div, original)
    expect(result.blocked).toBe(false)
    expect(result.similarity).toBeLessThan(0.5)
  })

  it("does not block completely different text", () => {
    const div = mockEssayDiv(GREW_UP_EXAMPLE)
    const different = "I grew up on a farm in Iowa and moved to California for college. The contrast between rural and urban life shaped my views on infrastructure spending and public transit investment."
    const result = detectCopyPaste(div, different)
    expect(result.blocked).toBe(false)
    expect(result.similarity).toBeLessThan(0.2)
  })

  it("does not block text that shares a few common words with example", () => {
    const div = mockEssayDiv(MOST_BROKEN_EXAMPLE)
    // Mentions "housing" and "San Francisco" like the example, but entirely original
    const topicalOverlap = "The permitting system is broken. But I think the real problem is that we don't have enough community involvement in local planning decisions and people feel disconnected from their local government."
    const result = detectCopyPaste(div, topicalOverlap)
    expect(result.blocked).toBe(false)
  })

  it("returns blocked=false for empty text", () => {
    const div = mockEssayDiv(GREW_UP_EXAMPLE)
    expect(detectCopyPaste(div, "").blocked).toBe(false)
    expect(detectCopyPaste(div, "").similarity).toBe(0)
  })

  it("returns blocked=false for very short text (< 3 words)", () => {
    const div = mockEssayDiv(GREW_UP_EXAMPLE)
    expect(detectCopyPaste(div, "hello world").blocked).toBe(false)
  })

  it("returns blocked=false when div has no data-example-text", () => {
    const div = mockEssayDiv() // no attribute
    expect(detectCopyPaste(div, GREW_UP_EXAMPLE).blocked).toBe(false)
  })

  it("returns blocked=false for null div", () => {
    expect(detectCopyPaste(null, "some text").blocked).toBe(false)
  })

  it("exports the correct message constant", () => {
    expect(COPY_PASTE_MESSAGE).toBe("I know this is a long form, but everything about this site relies on knowing more about you so we can give you information that you actually care about. Don't just paste the answers. Write what is true for you.")
  })
})
