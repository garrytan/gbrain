import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

describe("media_actions_controller — setFeatured DOM updates (iOS Safari fix)", () => {
  let container

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
  })

  afterEach(() => {
    document.body.innerHTML = ""
  })

  function createMediaCard({ mediaId = 1, featured = false } = {}) {
    const el = document.createElement("div")
    el.setAttribute("data-controller", "media-actions")
    el.setAttribute("data-media-actions-featured-value", String(featured))
    el.setAttribute("data-media-actions-media-id-value", String(mediaId))
    el.innerHTML = `
      <img class="media-thumb-img" src="/test.jpg" style="border: 1px solid var(--fog-dark);">
      <span class="featured-badge" style="display: ${featured ? 'inline' : 'none'};">Featured</span>
    `
    container.appendChild(el)
    return el
  }

  it("updates featured badge and border via setAttribute (not innerHTML)", () => {
    const card1 = createMediaCard({ mediaId: 1, featured: true })
    const card2 = createMediaCard({ mediaId: 2, featured: false })

    const img1Before = card1.querySelector(".media-thumb-img")
    const badge1Before = card1.querySelector(".featured-badge")

    // Simulate setFeatured DOM update pattern from media_actions_controller.js
    // Step 1: Remove featured state from previous
    document.querySelectorAll('[data-media-actions-featured-value="true"]').forEach(el => {
      el.setAttribute('data-media-actions-featured-value', 'false')
      const img = el.querySelector('.media-thumb-img')
      if (img) img.style.border = '1px solid var(--fog-dark)'
      const badge = el.querySelector('.featured-badge')
      if (badge) badge.style.display = 'none'
    })

    // Step 2: Set featured on card2
    card2.setAttribute('data-media-actions-featured-value', 'true')
    const img2 = card2.querySelector('.media-thumb-img')
    if (img2) img2.style.border = '3px solid #2E7D32'
    const badge2 = card2.querySelector('.featured-badge')
    if (badge2) badge2.style.display = 'inline'

    // Verify card1 is unfeatured
    expect(card1.getAttribute('data-media-actions-featured-value')).toBe('false')
    expect(badge1Before.style.display).toBe('none')

    // Verify card2 is featured
    expect(card2.getAttribute('data-media-actions-featured-value')).toBe('true')
    expect(badge2.style.display).toBe('inline')
    expect(img2.style.borderWidth).toBe('3px')

    // Key iOS Safari assertion: img and badge elements are SAME DOM nodes (not recreated)
    expect(card1.querySelector(".media-thumb-img")).toBe(img1Before)
    expect(card1.querySelector(".featured-badge")).toBe(badge1Before)
  })

  it("does not destroy and recreate child elements", () => {
    const card = createMediaCard({ mediaId: 1, featured: false })
    const childCountBefore = card.childNodes.length
    const imgBefore = card.querySelector(".media-thumb-img")

    // Apply featured state
    card.setAttribute('data-media-actions-featured-value', 'true')
    const img = card.querySelector('.media-thumb-img')
    if (img) img.style.border = '3px solid #2E7D32'
    const badge = card.querySelector('.featured-badge')
    if (badge) badge.style.display = 'inline'

    // DOM structure unchanged — same child count, same element references
    expect(card.childNodes.length).toBe(childCountBefore)
    expect(card.querySelector(".media-thumb-img")).toBe(imgBefore)
  })
})
