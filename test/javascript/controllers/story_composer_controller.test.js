import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { Application } from "@hotwired/stimulus"
import StoryComposerController from "controllers/story_composer_controller"

function buildHTML({ generateUrl = "", withQueue = true, withClusters = false } = {}) {
  const clusters = withClusters ? `
    <div data-story-composer-target="cluster"
         data-cluster-headline="BART Board Votes"
         data-cluster-urls='["https://example.com/bart1","https://example.com/bart2"]'
         data-cluster-brief="BART board voted on fare increase. Sources: SF Chronicle, Mercury News.">
      <button class="add-btn" data-action="story-composer#add"
              data-headline="BART Board Votes"
              data-urls='["https://example.com/bart1","https://example.com/bart2"]'
              data-brief="BART board voted on fare increase. Sources: SF Chronicle, Mercury News.">+</button>
    </div>
    <div data-story-composer-target="cluster"
         data-cluster-headline="Housing Pipeline"
         data-cluster-urls='["https://example.com/housing1"]'
         data-cluster-brief="New housing developments in pipeline.">
      <button class="add-btn" data-action="story-composer#add"
              data-headline="Housing Pipeline"
              data-urls='["https://example.com/housing1"]'
              data-brief="New housing developments in pipeline.">+</button>
    </div>
    <div data-story-composer-target="cluster"
         data-cluster-headline="Crime Stats"
         data-cluster-urls='["https://example.com/crime1"]'
         data-cluster-brief="Crime stats show decline in property theft.">
      <button class="add-btn" data-action="story-composer#add"
              data-headline="Crime Stats"
              data-urls='["https://example.com/crime1"]'
              data-brief="Crime stats show decline in property theft.">+</button>
    </div>
  ` : ""

  return `
    <meta name="csrf-token" content="test-csrf-token">
    <div data-controller="story-composer"
         ${generateUrl ? `data-story-composer-generate-url-value="${generateUrl}"` : ""}>
      ${clusters}
      <textarea data-story-composer-target="textarea"></textarea>
      <span data-story-composer-target="count">0 items</span>
      <button data-story-composer-target="submitBtn"
              data-action="story-composer#submit">Generate Post</button>
      <input type="checkbox" data-story-composer-target="outlineOnly" value="1">
      ${withQueue ? '<div data-story-composer-target="queue" style="display: none;"></div>' : ""}
      <div data-story-composer-target="toast"></div>
    </div>
  `
}

describe("StoryComposerController", () => {
  let application

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    sessionStorage.clear()
  })

  afterEach(() => {
    if (application) application.stop()
    document.body.innerHTML = ""
    vi.useRealTimers()
    vi.restoreAllMocks()
    sessionStorage.clear()
  })

  async function mount(opts = {}) {
    document.body.innerHTML = buildHTML(opts)
    application = Application.start()
    application.register("story-composer", StoryComposerController)
    await vi.advanceTimersByTimeAsync(0)
  }

  function textarea() {
    return document.querySelector('[data-story-composer-target="textarea"]')
  }

  function count() {
    return document.querySelector('[data-story-composer-target="count"]')
  }

  function submitBtn() {
    return document.querySelector('[data-story-composer-target="submitBtn"]')
  }

  function queue() {
    return document.querySelector('[data-story-composer-target="queue"]')
  }

  function toast() {
    return document.querySelector('[data-story-composer-target="toast"]')
  }

  // ─── add() ─────────────────────────────────────────────

  it("add appends headline + URLs to textarea", async () => {
    await mount()
    const btn = document.createElement("button")
    btn.dataset.headline = "Big Story"
    btn.dataset.urls = '["https://a.com","https://b.com"]'

    const event = { preventDefault: vi.fn(), currentTarget: btn }
    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.add(event)

    expect(textarea().value).toContain("# Big Story")
    expect(textarea().value).toContain("https://a.com")
    expect(textarea().value).toContain("https://b.com")
  })

  it("add updates count", async () => {
    await mount()
    const btn = document.createElement("button")
    btn.dataset.headline = "Story"
    btn.dataset.urls = '["https://a.com","https://b.com"]'

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.add({ preventDefault: vi.fn(), currentTarget: btn })

    expect(count().textContent).toBe("2 items")
  })

  // ─── addSingle() ───────────────────────────────────────

  it("addSingle appends single URL", async () => {
    await mount()
    const btn = document.createElement("button")
    btn.dataset.url = "https://example.com/article"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.addSingle({ preventDefault: vi.fn(), currentTarget: btn })

    expect(textarea().value).toContain("https://example.com/article")
    expect(count().textContent).toBe("1 item")
  })

  // ─── clear() ───────────────────────────────────────────

  it("clear empties textarea and resets count", async () => {
    await mount()
    textarea().value = "https://a.com\nhttps://b.com\n"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.clear()

    expect(textarea().value).toBe("")
    expect(count().textContent).toBe("0 items")
  })

  // ─── flashButton() ────────────────────────────────────

  it("flashButton adds and removes composer-added class", async () => {
    await mount()
    const btn = document.createElement("button")

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.flashButton(btn)

    expect(btn.classList.contains("composer-added")).toBe(true)

    await vi.advanceTimersByTimeAsync(600)
    expect(btn.classList.contains("composer-added")).toBe(false)
  })

  // ─── AJAX submit ──────────────────────────────────────

  it("AJAX submit clears textarea and adds queue item on success", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls" })

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        post_id: 1,
        edit_url: "/admin/posts/1/edit",
        title: "Generated Post"
      })
    })

    textarea().value = "# Test Story\nhttps://example.com\n"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    await ctrl.submit()

    expect(textarea().value).toBe("")
    expect(queue().style.display).not.toBe("none")
    expect(queue().innerHTML).toContain("Test Story")
    expect(queue().innerHTML).toContain("/admin/posts/1/edit")
  })

  it("AJAX submit shows error toast on 422", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls" })

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ error: "Prompt is required" })
    })

    textarea().value = "test"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    await ctrl.submit()

    expect(toast().innerHTML).toContain("Prompt is required")
  })

  it("AJAX submit shows error toast on network failure", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls" })

    global.fetch = vi.fn().mockRejectedValue(new Error("Network error"))

    textarea().value = "test"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    await ctrl.submit()

    expect(toast().innerHTML).toContain("Network error")
  })

  it("AJAX submit shows reload message on non-JSON response", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls" })

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.reject(new Error("Not JSON"))
    })

    textarea().value = "test"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    await ctrl.submit()

    expect(toast().innerHTML).toContain("Session expired")
  })

  it("double-click prevention disables button during request", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls" })

    let resolvePromise
    global.fetch = vi.fn().mockReturnValue(new Promise(resolve => {
      resolvePromise = resolve
    }))

    textarea().value = "test"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    const submitPromise = ctrl.submit()

    expect(submitBtn().disabled).toBe(true)

    resolvePromise({
      ok: true,
      json: () => Promise.resolve({ post_id: 1, edit_url: "/edit", title: "T" })
    })
    await submitPromise

    expect(submitBtn().disabled).toBe(false)
  })

  // ─── Queue persistence ────────────────────────────────

  it("queue items are stored in sessionStorage", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls" })

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        post_id: 1,
        edit_url: "/admin/posts/1/edit",
        title: "Generated"
      })
    })

    textarea().value = "# Stored Story\nhttps://example.com\n"

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    await ctrl.submit()

    const stored = JSON.parse(sessionStorage.getItem("storyComposerQueue"))
    expect(stored).toHaveLength(1)
    expect(stored[0].headline).toBe("Stored Story")
  })

  it("queue items are restored on connect", async () => {
    sessionStorage.setItem("storyComposerQueue", JSON.stringify([
      { editUrl: "/admin/posts/42/edit", headline: "Previous Story", timestamp: Date.now() }
    ]))

    await mount()

    expect(queue().style.display).not.toBe("none")
    expect(queue().innerHTML).toContain("Previous Story")
  })

  // ─── Keyboard shortcuts ───────────────────────────────

  it("j/k navigate clusters", async () => {
    await mount({ withClusters: true })

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }))
    await vi.advanceTimersByTimeAsync(0)

    const clusters = document.querySelectorAll('[data-story-composer-target="cluster"]')
    expect(clusters[0].classList.contains("cluster-focused")).toBe(true)

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }))
    await vi.advanceTimersByTimeAsync(0)

    expect(clusters[0].classList.contains("cluster-focused")).toBe(false)
    expect(clusters[1].classList.contains("cluster-focused")).toBe(true)

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k" }))
    await vi.advanceTimersByTimeAsync(0)

    expect(clusters[0].classList.contains("cluster-focused")).toBe(true)
    expect(clusters[1].classList.contains("cluster-focused")).toBe(false)
  })

  it("a adds focused cluster to composer including brief", async () => {
    await mount({ withClusters: true })

    // Navigate to first cluster
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }))
    await vi.advanceTimersByTimeAsync(0)

    // Press 'a' to add
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }))
    await vi.advanceTimersByTimeAsync(0)

    expect(textarea().value).toContain("BART Board Votes")
    expect(textarea().value).toContain("BART board voted on fare increase")
    expect(textarea().value).toContain("https://example.com/bart1")
  })

  it("keyboard shortcuts ignored when input is focused", async () => {
    await mount({ withClusters: true })

    textarea().focus()
    // Simulate keydown from textarea
    textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }))
    await vi.advanceTimersByTimeAsync(0)

    const clusters = document.querySelectorAll('[data-story-composer-target="cluster"]')
    expect(clusters[0].classList.contains("cluster-focused")).toBe(false)
  })

  // ─── Generate Top 3 ──────────────────────────────────

  it("generateTop3 submits top 3 clusters sequentially", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls", withClusters: true })

    let callCount = 0
    global.fetch = vi.fn().mockImplementation(() => {
      callCount++
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          post_id: callCount,
          edit_url: `/admin/posts/${callCount}/edit`,
          title: `Post ${callCount}`
        })
      })
    })

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    await ctrl.generateTop3()

    expect(callCount).toBe(3)
    const stored = JSON.parse(sessionStorage.getItem("storyComposerQueue"))
    expect(stored).toHaveLength(3)
  })

  // ─── add() with brief ──────────────────────────────────

  it("add includes brief text in textarea", async () => {
    await mount()
    const btn = document.createElement("button")
    btn.dataset.headline = "Big Story"
    btn.dataset.brief = "This is an important development in local politics."
    btn.dataset.urls = '["https://a.com","https://b.com"]'

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.add({ preventDefault: vi.fn(), currentTarget: btn })

    const value = textarea().value
    expect(value).toContain("# Big Story")
    expect(value).toContain("This is an important development in local politics.")
    expect(value).toContain("https://a.com")
    expect(value).toContain("https://b.com")
    // Verify order: headline before brief before URLs
    const headlineIdx = value.indexOf("# Big Story")
    const briefIdx = value.indexOf("This is an important")
    const urlIdx = value.indexOf("https://a.com")
    expect(headlineIdx).toBeLessThan(briefIdx)
    expect(briefIdx).toBeLessThan(urlIdx)
  })

  it("add works with brief only (no URLs)", async () => {
    await mount()
    const btn = document.createElement("button")
    btn.dataset.headline = "Brief Only Story"
    btn.dataset.brief = "Analysis of the situation shows clear trends."
    btn.dataset.urls = '[]'

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.add({ preventDefault: vi.fn(), currentTarget: btn })

    expect(textarea().value).toContain("# Brief Only Story")
    expect(textarea().value).toContain("Analysis of the situation")
  })

  it("add still works without brief", async () => {
    await mount()
    const btn = document.createElement("button")
    btn.dataset.headline = "No Brief Story"
    btn.dataset.urls = '["https://c.com"]'

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.add({ preventDefault: vi.fn(), currentTarget: btn })

    expect(textarea().value).toContain("# No Brief Story")
    expect(textarea().value).toContain("https://c.com")
  })

  it("add does nothing when no brief and no URLs", async () => {
    await mount()
    const btn = document.createElement("button")
    btn.dataset.headline = "Empty"
    btn.dataset.urls = '[]'

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    ctrl.add({ preventDefault: vi.fn(), currentTarget: btn })

    expect(textarea().value).toBe("")
  })

  // ─── buildPromptBlock() ─────────────────────────────────

  it("buildPromptBlock formats headline + brief + URLs", async () => {
    await mount()
    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )

    const block = ctrl.buildPromptBlock("My Headline", "The brief text.", ["https://a.com", "https://b.com"])
    expect(block).toBe("# My Headline\nThe brief text.\n\nhttps://a.com\nhttps://b.com\n\n")
  })

  it("buildPromptBlock omits brief when empty", async () => {
    await mount()
    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )

    const block = ctrl.buildPromptBlock("Headline Only", "", ["https://x.com"])
    expect(block).toBe("# Headline Only\n\nhttps://x.com\n\n")
  })

  it("buildPromptBlock omits trailing newline when no URLs", async () => {
    await mount()
    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )

    const block = ctrl.buildPromptBlock("Brief Only", "Some analysis.", [])
    expect(block).toBe("# Brief Only\nSome analysis.\n\n")
  })

  // ─── generateTop3 with brief ────────────────────────────

  it("generateTop3 includes brief in submitted prompt", async () => {
    await mount({ generateUrl: "/admin/posts/generate_from_urls", withClusters: true })

    const prompts = []
    global.fetch = vi.fn().mockImplementation((_url, opts) => {
      prompts.push(decodeURIComponent(opts.body))
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          post_id: 1,
          edit_url: "/admin/posts/1/edit",
          title: "Post"
        })
      })
    })

    const ctrl = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="story-composer"]'),
      "story-composer"
    )
    await ctrl.generateTop3()

    // First cluster prompt should include brief
    expect(prompts[0]).toContain("BART board voted on fare increase")
    expect(prompts[0]).toContain("https://example.com/bart1")
  })
})
