import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import MediaGridController from "controllers/media_grid_controller"

// ─── localStorage mock (pattern from auto_save_post_controller.test.js) ───

const store = {}
const localStorageMock = {
  getItem: vi.fn(key => store[key] ?? null),
  setItem: vi.fn((key, value) => { store[key] = String(value) }),
  removeItem: vi.fn(key => { delete store[key] }),
  clear: vi.fn(() => { for (const k of Object.keys(store)) delete store[k] })
}
Object.defineProperty(globalThis, "localStorage", { value: localStorageMock, writable: true })

function resetStore() {
  for (const k of Object.keys(store)) delete store[k]
  localStorageMock.getItem.mockClear()
  localStorageMock.setItem.mockClear()
}

// ─── HTML fixture ───

function mediaCard(id, type, status = "ready") {
  return `<div data-media-grid-target="card" data-media-id="${id}" data-media-type="${type}" data-media-status="${status}">
    <img class="media-thumb-img" src="https://cdn.example.com/${id}.jpg">
  </div>`
}

function buildHTML({ showLimit = 3 } = {}) {
  return `
    <textarea id="post-body-textarea"></textarea>
    <div data-controller="media-grid"
         data-media-grid-show-limit-value="${showLimit}">

      <!-- Filter pills -->
      <button data-media-grid-target="filterPill" data-filter="all" class="media-filter-pill--active">
        All <span class="media-filter-count">0</span>
      </button>
      <button data-media-grid-target="filterPill" data-filter="photo">
        Photos <span class="media-filter-count">0</span>
      </button>
      <button data-media-grid-target="filterPill" data-filter="video">
        Videos <span class="media-filter-count">0</span>
      </button>
      <button data-media-grid-target="filterPill" data-filter="broken" style="display: none;">
        Broken <span class="media-filter-count">0</span>
      </button>

      <!-- Size buttons -->
      <button data-media-grid-target="sizeBtn" data-size="sm">S</button>
      <button data-media-grid-target="sizeBtn" data-size="md">M</button>
      <button data-media-grid-target="sizeBtn" data-size="lg">L</button>

      <!-- Main grid -->
      <div data-media-grid-target="grid" class="media-grid--md">
        ${mediaCard(1, "photo")}
        ${mediaCard(2, "photo")}
        ${mediaCard(3, "pdf_chart")}
        ${mediaCard(4, "video")}
        ${mediaCard(5, "youtube")}
        ${mediaCard(6, "photo", "error")}
      </div>

      <!-- Show more button -->
      <button data-media-grid-target="showMoreBtn" style="display: none;"></button>

      <!-- Empty state -->
      <div data-media-grid-target="emptyState" style="display: none;"></div>

      <!-- Broken section -->
      <div data-media-grid-target="brokenSection" style="display: none;">
        <details>
          <summary>
            <span data-media-grid-target="brokenCount">0</span> broken
          </summary>
          <div data-media-grid-target="brokenGrid" class="media-grid--md"></div>
        </details>
      </div>

      <!-- Hover preview -->
      <div data-media-grid-target="preview" style="display: none; position: fixed;">
        <img src="">
      </div>
    </div>
  `
}

// ─── Helpers ───

function tick(ms = 10) {
  return new Promise(r => setTimeout(r, ms))
}

function getController() {
  const el = document.querySelector("[data-controller='media-grid']")
  return Application.start().getControllerForElementAndIdentifier(el, "media-grid")
}

function mainGridCards() {
  const grid = document.querySelector("[data-media-grid-target='grid']")
  return Array.from(grid.querySelectorAll("[data-media-grid-target='card']"))
}

function brokenGridCards() {
  const grid = document.querySelector("[data-media-grid-target='brokenGrid']")
  return Array.from(grid.querySelectorAll("[data-media-grid-target='card']"))
}

// ─── Tests ───

describe("MediaGridController", () => {
  let application

  beforeEach(async () => {
    resetStore()
    document.body.innerHTML = buildHTML()

    application = Application.start()
    application.register("media-grid", MediaGridController)
    await tick()
  })

  afterEach(() => {
    application.stop()
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  })

  // ─── Lifecycle ───

  describe("connect", () => {
    it("restores size from localStorage", async () => {
      application.stop()
      document.body.innerHTML = ""
      resetStore()

      store.mediaGridSize = "lg"
      document.body.innerHTML = buildHTML()
      application = Application.start()
      application.register("media-grid", MediaGridController)
      await tick()

      const grid = document.querySelector("[data-media-grid-target='grid']")
      expect(grid.classList.contains("media-grid--lg")).toBe(true)
    })

    it("falls back to md when localStorage is empty", () => {
      const grid = document.querySelector("[data-media-grid-target='grid']")
      expect(grid.classList.contains("media-grid--md")).toBe(true)
    })

    it("moves broken cards on connect", () => {
      // Card 6 has status="error" — should have been moved to broken grid
      expect(brokenGridCards().length).toBe(1)
      expect(brokenGridCards()[0].dataset.mediaId).toBe("6")
    })
  })

  describe("disconnect", () => {
    it("removes textarea listener on disconnect", () => {
      const textarea = document.getElementById("post-body-textarea")
      const spy = vi.spyOn(textarea, "removeEventListener")

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.disconnect()

      expect(spy).toHaveBeenCalledWith("input", expect.any(Function))
    })
  })

  // ─── Filter Pills ───

  describe("filter pills", () => {
    it("shows all main grid cards with 'all' filter (default)", () => {
      const cards = mainGridCards()
      const filtered = cards.filter(c => c.classList.contains("media-card--filtered"))
      expect(filtered.length).toBe(0)
    })

    it("shows only photo and pdf_chart with 'photo' filter", () => {
      const pill = document.querySelector("[data-filter='photo']")
      pill.dispatchEvent(new Event("click", { bubbles: true }))
      pill.click()

      // Manually trigger the filter action
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.filterValue = "photo"
      controller._applyFilter()
      controller._applyShowMore()

      const cards = mainGridCards()
      cards.forEach(card => {
        const type = card.dataset.mediaType
        if (type === "photo" || type === "pdf_chart") {
          expect(card.classList.contains("media-card--filtered")).toBe(false)
        } else {
          expect(card.classList.contains("media-card--filtered")).toBe(true)
        }
      })
    })

    it("shows only video types with 'video' filter", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.filterValue = "video"
      controller._applyFilter()

      const cards = mainGridCards()
      cards.forEach(card => {
        const type = card.dataset.mediaType
        if (type === "video" || type === "youtube" || type === "animated_gif") {
          expect(card.classList.contains("media-card--filtered")).toBe(false)
        } else {
          expect(card.classList.contains("media-card--filtered")).toBe(true)
        }
      })
    })

    it("hides main grid and shows broken section with 'broken' filter", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.filterValue = "broken"
      controller._applyFilter()

      const grid = document.querySelector("[data-media-grid-target='grid']")
      expect(grid.style.display).toBe("none")
    })

    it("updates filter pill counts", () => {
      // 5 cards in main grid (card 6 moved to broken), 2 photo + 1 pdf_chart + 1 video + 1 youtube
      const allBadge = document.querySelector("[data-filter='all'] .media-filter-count")
      const photoBadge = document.querySelector("[data-filter='photo'] .media-filter-count")
      const videoBadge = document.querySelector("[data-filter='video'] .media-filter-count")

      expect(allBadge.textContent).toBe("5")
      expect(photoBadge.textContent).toBe("3") // 2 photo + 1 pdf_chart
      expect(videoBadge.textContent).toBe("2") // 1 video + 1 youtube
    })

    it("sets active class on selected pill", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.filterValue = "photo"
      controller._applyFilter()

      const allPill = document.querySelector("[data-filter='all']")
      const photoPill = document.querySelector("[data-filter='photo']")
      expect(allPill.classList.contains("media-filter-pill--active")).toBe(false)
      expect(photoPill.classList.contains("media-filter-pill--active")).toBe(true)
    })

    it("shows empty state when no cards match filter", () => {
      // Set filter to video, but remove all video cards first
      const cards = mainGridCards()
      cards.filter(c => c.dataset.mediaType === "video" || c.dataset.mediaType === "youtube")
        .forEach(c => c.remove())

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.filterValue = "video"
      controller._applyFilter()

      const emptyState = document.querySelector("[data-media-grid-target='emptyState']")
      expect(emptyState.style.display).toBe("")
      expect(emptyState.textContent).toBe("No videos")
    })

    it("shows 'No media' for empty all filter", () => {
      // Remove all main grid cards
      mainGridCards().forEach(c => c.remove())

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller._applyFilter()

      const emptyState = document.querySelector("[data-media-grid-target='emptyState']")
      expect(emptyState.textContent).toBe("No media")
    })
  })

  // ─── Show More / Collapse ───

  describe("show more / collapse", () => {
    it("hides cards beyond showLimit with overflow class", () => {
      // showLimit = 3, we have 5 cards in main grid
      const cards = mainGridCards()
      const overflowCards = cards.filter(c => c.classList.contains("media-card--overflow"))
      expect(overflowCards.length).toBe(2) // cards 4 and 5
    })

    it("shows 'Show all N' button text when collapsed", () => {
      const btn = document.querySelector("[data-media-grid-target='showMoreBtn']")
      expect(btn.style.display).toBe("")
      expect(btn.textContent).toBe("Show all 5")
    })

    it("shows 'Collapse' button text when expanded", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.expandedValue = true
      controller._applyShowMore()

      const btn = document.querySelector("[data-media-grid-target='showMoreBtn']")
      expect(btn.textContent).toBe("Collapse")
    })

    it("hides button when all cards fit within limit", async () => {
      // Recreate with high limit so all fit
      application.stop()
      document.body.innerHTML = ""
      resetStore()

      document.body.innerHTML = buildHTML({ showLimit: 20 })
      application = Application.start()
      application.register("media-grid", MediaGridController)
      await tick()

      const btn = document.querySelector("[data-media-grid-target='showMoreBtn']")
      expect(btn.style.display).toBe("none")
    })

    it("removes overflow class when expanded", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.expandedValue = true
      controller._applyShowMore()

      const cards = mainGridCards()
      const overflowCards = cards.filter(c => c.classList.contains("media-card--overflow"))
      expect(overflowCards.length).toBe(0)
    })
  })

  // ─── Broken Detection ───

  describe("broken detection", () => {
    it("moves cards with status=error to broken grid on connect", () => {
      const brokenCards = brokenGridCards()
      expect(brokenCards.length).toBe(1)
      expect(brokenCards[0].dataset.mediaId).toBe("6")
      expect(brokenCards[0].dataset.mediaBroken).toBe("true")
    })

    it("updates broken count badge", () => {
      const count = document.querySelector("[data-media-grid-target='brokenCount']")
      expect(count.textContent).toBe("1")
    })

    it("shows broken section when count > 0", () => {
      const section = document.querySelector("[data-media-grid-target='brokenSection']")
      expect(section.style.display).toBe("")
    })

    it("hides broken section when count is 0", async () => {
      // Recreate without broken cards
      application.stop()
      document.body.innerHTML = ""
      resetStore()

      document.body.innerHTML = `
        <textarea id="post-body-textarea"></textarea>
        <div data-controller="media-grid">
          <button data-media-grid-target="filterPill" data-filter="all"><span class="media-filter-count">0</span></button>
          <button data-media-grid-target="filterPill" data-filter="photo"><span class="media-filter-count">0</span></button>
          <button data-media-grid-target="filterPill" data-filter="video"><span class="media-filter-count">0</span></button>
          <button data-media-grid-target="filterPill" data-filter="broken" style="display: none;"><span class="media-filter-count">0</span></button>
          <button data-media-grid-target="sizeBtn" data-size="sm">S</button>
          <button data-media-grid-target="sizeBtn" data-size="md">M</button>
          <button data-media-grid-target="sizeBtn" data-size="lg">L</button>
          <div data-media-grid-target="grid" class="media-grid--md">
            ${mediaCard(1, "photo")}
          </div>
          <button data-media-grid-target="showMoreBtn" style="display: none;"></button>
          <div data-media-grid-target="emptyState" style="display: none;"></div>
          <div data-media-grid-target="brokenSection" style="display: none;">
            <details><summary><span data-media-grid-target="brokenCount">0</span></summary>
            <div data-media-grid-target="brokenGrid" class="media-grid--md"></div></details>
          </div>
          <div data-media-grid-target="preview" style="display: none;"><img src=""></div>
        </div>
      `
      application = Application.start()
      application.register("media-grid", MediaGridController)
      await tick()

      const section = document.querySelector("[data-media-grid-target='brokenSection']")
      expect(section.style.display).toBe("none")
    })

    it("onImageError marks card broken and moves it", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      // Card 1 is in main grid — simulate image error
      const card1 = mainGridCards().find(c => c.dataset.mediaId === "1")
      const img = card1.querySelector("img.media-thumb-img")
      const event = { target: img }

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      controller.onImageError(event)

      expect(card1.dataset.mediaBroken).toBe("true")
      expect(card1.classList.contains("media-card--broken")).toBe(true)
      // Should now be in broken grid
      expect(brokenGridCards().find(c => c.dataset.mediaId === "1")).toBeTruthy()
      // Broken count updated
      expect(document.querySelector("[data-media-grid-target='brokenCount']").textContent).toBe("2")

      warnSpy.mockRestore()
    })

    it("replaces broken img with placeholder div", () => {
      const brokenCard = brokenGridCards()[0]
      const placeholder = brokenCard.querySelector("div.media-thumb-img")
      expect(placeholder).toBeTruthy()
      expect(placeholder.textContent).toContain("Broken")
    })

    it("moves cards with status=pending to broken grid", async () => {
      application.stop()
      document.body.innerHTML = ""
      resetStore()

      document.body.innerHTML = `
        <textarea id="post-body-textarea"></textarea>
        <div data-controller="media-grid">
          <button data-media-grid-target="filterPill" data-filter="all"><span class="media-filter-count">0</span></button>
          <button data-media-grid-target="filterPill" data-filter="broken" style="display: none;"><span class="media-filter-count">0</span></button>
          <button data-media-grid-target="sizeBtn" data-size="md">M</button>
          <div data-media-grid-target="grid" class="media-grid--md">
            ${mediaCard(10, "photo", "pending")}
            ${mediaCard(11, "photo", "downloading")}
          </div>
          <button data-media-grid-target="showMoreBtn" style="display: none;"></button>
          <div data-media-grid-target="emptyState" style="display: none;"></div>
          <div data-media-grid-target="brokenSection" style="display: none;">
            <details><summary><span data-media-grid-target="brokenCount">0</span></summary>
            <div data-media-grid-target="brokenGrid" class="media-grid--md"></div></details>
          </div>
          <div data-media-grid-target="preview" style="display: none;"><img src=""></div>
        </div>
      `
      application = Application.start()
      application.register("media-grid", MediaGridController)
      await tick()

      const broken = brokenGridCards()
      expect(broken.length).toBe(2)
      expect(broken.map(c => c.dataset.mediaId).sort()).toEqual(["10", "11"])
    })
  })

  // ─── Size Toggle + localStorage ───

  describe("size toggle", () => {
    it("applies size class to grid", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.sizeValue = "lg"
      controller._applySize()

      const grid = document.querySelector("[data-media-grid-target='grid']")
      expect(grid.classList.contains("media-grid--lg")).toBe(true)
      expect(grid.classList.contains("media-grid--md")).toBe(false)
    })

    it("applies size class to broken grid too", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.sizeValue = "sm"
      controller._applySize()

      const brokenGrid = document.querySelector("[data-media-grid-target='brokenGrid']")
      expect(brokenGrid.classList.contains("media-grid--sm")).toBe(true)
    })

    it("persists size to localStorage", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.sizeValue = "lg"
      controller._persistSize()

      expect(localStorageMock.setItem).toHaveBeenCalledWith("mediaGridSize", "lg")
    })

    it("sets active class on current size button", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller.sizeValue = "sm"
      controller._applySize()

      const smBtn = document.querySelector("[data-size='sm']")
      const mdBtn = document.querySelector("[data-size='md']")
      expect(smBtn.classList.contains("media-size-btn--active")).toBe(true)
      expect(mdBtn.classList.contains("media-size-btn--active")).toBe(false)
    })

    it("ignores invalid localStorage values", async () => {
      application.stop()
      document.body.innerHTML = ""
      resetStore()

      store.mediaGridSize = "invalid"
      document.body.innerHTML = buildHTML()
      application = Application.start()
      application.register("media-grid", MediaGridController)
      await tick()

      const grid = document.querySelector("[data-media-grid-target='grid']")
      expect(grid.classList.contains("media-grid--md")).toBe(true)
    })
  })

  // ─── _scanBody — "Used in Body" Indicator ───

  describe("_scanBody", () => {
    it("marks cards as used when ID found in textarea", () => {
      const textarea = document.getElementById("post-body-textarea")
      textarea.value = "Check out {{media:1}} and {{media:2}}"

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller._scanBody()

      const card1 = document.querySelector("[data-media-id='1']")
      const card2 = document.querySelector("[data-media-id='2']")
      const card4 = document.querySelector("[data-media-id='4']")
      expect(card1.dataset.mediaUsed).toBe("true")
      expect(card2.dataset.mediaUsed).toBe("true")
      expect(card4.dataset.mediaUsed).toBeUndefined()
    })

    it("clears used attribute when ID removed from body", () => {
      const textarea = document.getElementById("post-body-textarea")
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      textarea.value = "{{media:1}}"
      controller._scanBody()
      expect(document.querySelector("[data-media-id='1']").dataset.mediaUsed).toBe("true")

      textarea.value = ""
      controller._scanBody()
      expect(document.querySelector("[data-media-id='1']").dataset.mediaUsed).toBeUndefined()
    })

    it("matches {{media:ID}} without caption", () => {
      const textarea = document.getElementById("post-body-textarea")
      textarea.value = "{{media:4}}"

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller._scanBody()

      expect(document.querySelector("[data-media-id='4']").dataset.mediaUsed).toBe("true")
    })

    it("matches {{media:ID|caption}} with caption (regression)", () => {
      const textarea = document.getElementById("post-body-textarea")
      textarea.value = "{{media:1|A beautiful sunset over the bay}}"

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller._scanBody()

      expect(document.querySelector("[data-media-id='1']").dataset.mediaUsed).toBe("true")
    })

    it("matches mixed captioned and uncaptioned embeds", () => {
      const textarea = document.getElementById("post-body-textarea")
      textarea.value = "Here is {{media:1|Photo caption}} and also {{media:4}} for video"

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      controller._scanBody()

      expect(document.querySelector("[data-media-id='1']").dataset.mediaUsed).toBe("true")
      expect(document.querySelector("[data-media-id='4']").dataset.mediaUsed).toBe("true")
      expect(document.querySelector("[data-media-id='2']").dataset.mediaUsed).toBeUndefined()
    })

    it("debounces on textarea input", () => {
      vi.useFakeTimers()

      const textarea = document.getElementById("post-body-textarea")
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      const spy = vi.spyOn(controller, "_scanBody")
      spy.mockClear()

      textarea.value = "{{media:1}}"
      textarea.dispatchEvent(new Event("input", { bubbles: true }))

      // Not called yet (debounced)
      expect(spy).not.toHaveBeenCalled()

      vi.advanceTimersByTime(300)
      expect(spy).toHaveBeenCalledTimes(1)

      vi.useRealTimers()
    })
  })

  // ─── Hover Preview ───

  describe("hover preview", () => {
    it("throttles preview updates to 80ms", () => {
      vi.useFakeTimers()

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      const spy = vi.spyOn(controller, "_showPreviewAt")

      const card = mainGridCards()[0]
      const img = card.querySelector("img.media-thumb-img")
      const event = { target: img, clientX: 100, clientY: 200 }

      controller.showPreview(event)
      expect(spy).not.toHaveBeenCalled()

      vi.advanceTimersByTime(80)
      expect(spy).toHaveBeenCalledTimes(1)

      vi.useRealTimers()
    })

    it("skips broken cards", () => {
      vi.useFakeTimers()

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")
      const spy = vi.spyOn(controller, "_showPreviewAt")

      const brokenCard = brokenGridCards()[0]
      const event = { target: brokenCard, clientX: 100, clientY: 200 }

      controller.showPreview(event)
      vi.advanceTimersByTime(80)
      expect(spy).not.toHaveBeenCalled()

      vi.useRealTimers()
    })

    it("sets preview image src and shows preview", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      controller._showPreviewAt("https://cdn.example.com/1.jpg", 100, 200)

      const preview = document.querySelector("[data-media-grid-target='preview']")
      const previewImg = preview.querySelector("img")
      expect(preview.style.display).toBe("block")
      expect(previewImg.src).toBe("https://cdn.example.com/1.jpg")
    })

    it("positions preview 20px right and 100px above cursor by default", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      // Set viewport large enough that no edge flipping triggers
      Object.defineProperty(window, "innerWidth", { value: 1920, writable: true })
      Object.defineProperty(window, "innerHeight", { value: 1080, writable: true })

      controller._showPreviewAt("https://cdn.example.com/1.jpg", 400, 500)

      const preview = document.querySelector("[data-media-grid-target='preview']")
      expect(preview.style.left).toBe("420px") // 400 + 20
      expect(preview.style.top).toBe("400px")  // 500 - 100
    })

    it("flips left when near right edge of viewport", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      Object.defineProperty(window, "innerWidth", { value: 500, writable: true })
      Object.defineProperty(window, "innerHeight", { value: 1080, writable: true })

      // mouseX=400, left would be 420, 420+408 > 480, so flip
      controller._showPreviewAt("https://cdn.example.com/1.jpg", 400, 500)

      const preview = document.querySelector("[data-media-grid-target='preview']")
      const left = parseInt(preview.style.left)
      expect(left).toBe(400 - 408 - 20) // mouseX - previewW - 20 = -28
    })

    it("moves up when near bottom edge of viewport", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      Object.defineProperty(window, "innerWidth", { value: 1920, writable: true })
      Object.defineProperty(window, "innerHeight", { value: 500, writable: true })

      // mouseY=450, top would be 350, 350+408 > 480, so flip up
      controller._showPreviewAt("https://cdn.example.com/1.jpg", 100, 450)

      const preview = document.querySelector("[data-media-grid-target='preview']")
      const top = parseInt(preview.style.top)
      expect(top).toBe(500 - 408 - 20) // vh - previewH - 20 = 72
    })

    it("clamps top to minimum 10px", () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      Object.defineProperty(window, "innerWidth", { value: 1920, writable: true })
      Object.defineProperty(window, "innerHeight", { value: 1080, writable: true })

      // mouseY=50, top would be -50, which is < 10
      controller._showPreviewAt("https://cdn.example.com/1.jpg", 100, 50)

      const preview = document.querySelector("[data-media-grid-target='preview']")
      const top = parseInt(preview.style.top)
      expect(top).toBe(10)
    })

    it("hidePreview clears timeout and hides preview", () => {
      vi.useFakeTimers()

      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      // First show it
      controller._showPreviewAt("https://cdn.example.com/1.jpg", 100, 200)
      const preview = document.querySelector("[data-media-grid-target='preview']")
      expect(preview.style.display).toBe("block")

      // Now trigger a pending showPreview and immediately hide
      const card = mainGridCards()[0]
      const img = card.querySelector("img.media-thumb-img")
      controller.showPreview({ target: img, clientX: 100, clientY: 200 })
      controller.hidePreview()

      expect(preview.style.display).toBe("none")
      expect(controller._previewThrottle).toBeNull()

      // Advancing time should NOT show preview again
      vi.advanceTimersByTime(80)
      expect(preview.style.display).toBe("none")

      vi.useRealTimers()
    })
  })

  // ─── MutationObserver ───

  describe("MutationObserver", () => {
    it("resets filter to 'all' when new card added", async () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      // Set filter to photo first
      controller.filterValue = "photo"
      controller._applyFilter()
      expect(controller.filterValue).toBe("photo")

      // Add a new card to the grid (simulates upload controller adding a card)
      const grid = document.querySelector("[data-media-grid-target='grid']")
      const newCard = document.createElement("div")
      newCard.innerHTML = '<img class="media-thumb-img" src="new.jpg">'
      grid.appendChild(newCard)

      // MutationObserver fires async
      await tick(50)

      expect(controller.filterValue).toBe("all")
    })

    it("ignores cards that already have mediaGridTarget data", async () => {
      const el = document.querySelector("[data-controller='media-grid']")
      const controller = application.getControllerForElementAndIdentifier(el, "media-grid")

      controller.filterValue = "photo"
      controller._applyFilter()

      // Add a card that's already tagged (shouldn't trigger reset)
      const grid = document.querySelector("[data-media-grid-target='grid']")
      const existingCard = document.createElement("div")
      existingCard.dataset.mediaGridTarget = "card"
      grid.appendChild(existingCard)

      await tick(50)

      // Filter should NOT have been reset because the card was already tagged
      expect(controller.filterValue).toBe("photo")
    })
  })
})
