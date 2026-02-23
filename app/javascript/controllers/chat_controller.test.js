import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { Application } from "@hotwired/stimulus"
import ChatController, { parseSSEChunk } from "./chat_controller"

function tick() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function buildHTML(conversationId = 1) {
  return `
    <meta name="csrf-token" content="test-token">
    <div data-controller="chat"
         data-chat-conversation-id-value="${conversationId}"
         data-chat-needs-greeting-value="false">
      <div data-chat-target="messages" id="messages">
        <div class="chat-message">Existing message</div>
      </div>
      <div data-chat-target="loading" class="hidden">Loading...</div>
      <form data-chat-target="form">
        <input data-chat-target="input" type="text">
        <button data-chat-target="submitButton" type="submit">Send</button>
      </form>
    </div>
  `
}

describe("ChatController — scroll behavior", () => {
  let application

  beforeEach(async () => {
    // Mock scrollTo before Stimulus connects (jsdom doesn't implement it)
    Element.prototype.scrollTo = vi.fn()

    document.body.innerHTML = buildHTML()
    application = Application.start()
    application.register("chat", ChatController)
    await tick()
  })

  afterEach(() => {
    application.stop()
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  })

  function getController() {
    const el = document.querySelector('[data-controller="chat"]')
    return application.getControllerForElementAndIdentifier(el, "chat")
  }

  function messagesTarget() {
    return document.querySelector('[data-chat-target="messages"]')
  }

  // ─── Test 1: scrollToBottom is called on connect ───

  it("scrolls to bottom on connect", async () => {
    // scrollTo was already called during connect() — verify it was called
    expect(messagesTarget().scrollTo).toHaveBeenCalledWith({
      top: messagesTarget().scrollHeight,
      behavior: "smooth",
    })
  })

  // ─── Test 2: scrollToBottom is NOT called during streaming chunks ───

  it("does NOT scroll to bottom when handling chunk events during streaming", () => {
    const ctrl = getController()
    const scrollToSpy = vi.fn()
    messagesTarget().scrollTo = scrollToSpy

    // Simulate streaming state
    ctrl.isStreaming = true
    const messageEl = ctrl.createStreamingMessage()

    // Handle chunk events — should NOT call scrollToBottom
    scrollToSpy.mockClear()
    ctrl.handleSSEEvent("chunk", { content: "Hello " }, messageEl)
    ctrl.handleSSEEvent("chunk", { content: "world" }, messageEl)

    expect(scrollToSpy).not.toHaveBeenCalled()
  })

  // ─── Test 3: scrollToBottom IS called when streaming completes ───

  it("scrolls to bottom when streaming completes", async () => {
    const ctrl = getController()

    // Mock fetch to return a simple stream
    const mockReader = {
      read: vi.fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            'event: chunk\ndata: {"content":"Hello"}\n\nevent: done\ndata: {"html":"<div>Hello</div>"}\n\n'
          ),
        })
        .mockResolvedValueOnce({ done: true, value: undefined }),
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      body: { getReader: () => mockReader },
    }))

    const scrollToSpy = vi.fn()
    messagesTarget().scrollTo = scrollToSpy

    await ctrl.submitStream("test message")

    // scrollToBottom should have been called in the finally block
    // (appendUserMessage calls it once, then the finally block calls it again)
    expect(scrollToSpy).toHaveBeenCalled()
    expect(ctrl.isStreaming).toBe(false)

    vi.unstubAllGlobals()
  })

  // ─── Test 4: MutationObserver does NOT trigger scroll during streaming ───

  it("MutationObserver does NOT scroll during streaming", async () => {
    const ctrl = getController()
    const scrollToSpy = vi.fn()
    messagesTarget().scrollTo = scrollToSpy

    // Set streaming state
    ctrl.isStreaming = true
    scrollToSpy.mockClear()

    // Trigger a DOM mutation (fires the MutationObserver)
    const newDiv = document.createElement("div")
    newDiv.textContent = "New message"
    messagesTarget().appendChild(newDiv)

    // MutationObserver is async — wait for it
    await tick()
    await tick()

    expect(scrollToSpy).not.toHaveBeenCalled()
  })

  // ─── Test 5: disconnect cleans up timers ───

  it("disconnect clears all pending timers", () => {
    const ctrl = getController()

    // Clear any timers created during connect (e.g., pollForRenderedTweets)
    ctrl._clearAllTimers()

    // Add some tracked timeouts
    ctrl._trackedTimeout(() => {}, 5000)
    ctrl._trackedTimeout(() => {}, 5000)
    expect(ctrl._pendingTimeouts.size).toBe(2)

    // Add a tracked interval
    ctrl._pendingInterval = setInterval(() => {}, 5000)
    expect(ctrl._pendingInterval).not.toBeNull()

    // Disconnect should clear everything
    ctrl.disconnect()

    expect(ctrl._pendingTimeouts.size).toBe(0)
    expect(ctrl._pendingInterval).toBeNull()
  })

  // ─── Test 6: MutationObserver DOES trigger scroll when not streaming ───

  it("MutationObserver scrolls when NOT streaming", async () => {
    const ctrl = getController()
    const scrollToSpy = vi.fn()
    messagesTarget().scrollTo = scrollToSpy

    // Ensure not streaming
    ctrl.isStreaming = false
    scrollToSpy.mockClear()

    // Trigger a DOM mutation
    const newDiv = document.createElement("div")
    newDiv.textContent = "New message from greeting"
    messagesTarget().appendChild(newDiv)

    // MutationObserver fires asynchronously
    await tick()
    await tick()

    expect(scrollToSpy).toHaveBeenCalled()
  })

  // ─── Test 7: disconnect cleans up MutationObserver ───

  it("disconnect cleans up MutationObserver", () => {
    const ctrl = getController()
    expect(ctrl.observer).toBeDefined()

    const spy = vi.spyOn(ctrl.observer, "disconnect")
    ctrl.disconnect()

    expect(spy).toHaveBeenCalled()
  })

  // ─── Test 8: parseSSEChunk is exported and works ───

  it("exports parseSSEChunk that parses SSE events correctly", () => {
    const input = 'event: chunk\ndata: {"content":"hello"}\n\n'
    const result = parseSSEChunk(input)
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toEqual({ event: "chunk", data: { content: "hello" } })
    expect(result.buffer).toBe("")
  })
})
