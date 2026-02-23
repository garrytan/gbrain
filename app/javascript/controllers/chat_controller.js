import { Controller } from "@hotwired/stimulus"
import { marked } from "marked"

// Parses raw SSE text into an array of {event, data} objects.
// Stateful: pass buffer/eventType back in on subsequent calls to handle chunk boundaries.
export function parseSSEChunk(text, buffer = "", eventType = null) {
  buffer += text
  const lines = buffer.split("\n")
  buffer = lines.pop() // Keep incomplete line in buffer
  const events = []

  for (const line of lines) {
    if (line.startsWith("event: ")) {
      eventType = line.slice(7)
    } else if (line.startsWith("data: ") && eventType) {
      try {
        events.push({ event: eventType, data: JSON.parse(line.slice(6)) })
      } catch (e) {
        // skip malformed JSON
      }
      eventType = null
    }
  }

  return { events, buffer, eventType }
}

export default class extends Controller {
  static targets = ["messages", "form", "input", "loading", "submitButton"]
  static values = { conversationId: Number, needsGreeting: String, admin: Boolean }

  // Track user message count for signup gating
  userMessageCount = 0

  // Store pending message content while signup modal is open
  pendingMessageContent = null

  // Streaming state — suppresses auto-scroll during chunk delivery
  isStreaming = false

  // Timer tracking for cleanup on disconnect
  _pendingTimeouts = new Set()
  _pendingInterval = null

  connect() {
    this.scrollToBottom()

    // Watch for new messages being added and auto-scroll (but not during streaming)
    if (this.hasMessagesTarget) {
      this.observer = new MutationObserver(() => {
        if (!this.isStreaming) {
          this.scrollToBottom()
        }
      })
      this.observer.observe(this.messagesTarget, { childList: true, subtree: true })
    }

    // Check for pending message from signup flow (stored in sessionStorage)
    this.checkPendingMessage()

    // Lazy-load greeting for new conversations
    if (this.needsGreetingValue === "true") {
      this.fetchGreeting()
    }

    // Adjust any existing tweet embeds on page load
    this.pollForRenderedTweets()
  }

  // Check sessionStorage for pending message from signup flow
  checkPendingMessage() {
    const pending = sessionStorage.getItem('pendingChatMessage')
    if (!pending) return

    try {
      const { content, conversationId } = JSON.parse(pending)

      // Only process if this is the right conversation
      if (conversationId !== this.conversationIdValue) return

      // Clear from storage first to prevent double-send
      sessionStorage.removeItem('pendingChatMessage')

      // Send via streaming
      this.submitStream(content)
    } catch (e) {
      sessionStorage.removeItem('pendingChatMessage')
    }
  }

  fetchGreeting() {
    this.fetchingGreeting = true
    this.showLoading()
    this.disableInput()

    fetch(`/chat/conversations/${this.conversationIdValue}/messages/greeting`, {
      method: "POST",
      headers: {
        "Accept": "text/vnd.turbo-stream.html",
        "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]').content
      }
    })
    .then(response => response.text())
    .then(html => {
      this.fetchingGreeting = false
      if (html) {
        Turbo.renderStreamMessage(html)
      }
      this.hideLoading()
      this.enableInput()
      this.scrollToBottom()
      this.reloadTwitterWidgets()
    })
    .catch(error => {
      this.fetchingGreeting = false
      console.error("Greeting fetch error:", error)
      this.hideLoading()
      this.enableInput()
    })
  }

  disconnect() {
    if (this.observer) {
      this.observer.disconnect()
    }
    // Clean up any pending timers
    this._clearAllTimers()
  }

  _clearAllTimers() {
    for (const id of this._pendingTimeouts) {
      clearTimeout(id)
    }
    this._pendingTimeouts.clear()
    if (this._pendingInterval) {
      clearInterval(this._pendingInterval)
      this._pendingInterval = null
    }
  }

  // Tracked setTimeout that auto-cleans from the set when fired
  _trackedTimeout(fn, ms) {
    const id = setTimeout(() => {
      this._pendingTimeouts.delete(id)
      fn()
    }, ms)
    this._pendingTimeouts.add(id)
    return id
  }

  submit(event) {
    event.preventDefault()

    const content = this.inputTarget.value.trim()
    if (!content) return

    // Check if signup is required (home page chat flow)
    const homeChatContainer = this.element.closest('[data-home-chat-needs-password-value]')
    if (homeChatContainer) {
      const needsPassword = homeChatContainer.dataset.homeChatNeedsPasswordValue === 'true'
      if (needsPassword && this.userMessageCount >= 1) {
        this.sendMessageWithSignupGate(content)
        return
      }
      this.userMessageCount++
    }

    this.submitStream(content)
  }

  // ─── SSE Streaming ───

  async submitStream(content) {
    this.isStreaming = true
    this.appendUserMessage(content)
    this.inputTarget.value = ""
    this.showLoading()
    this.disableInput()

    const csrfToken = document.querySelector('meta[name="csrf-token"]').content
    const streamUrl = `/chat/conversations/${this.conversationIdValue}/messages/stream`
    let messageEl = null

    try {
      const response = await fetch(streamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-CSRF-Token": csrfToken
        },
        body: new URLSearchParams({ content })
      })

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let eventType = null

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const result = parseSSEChunk(decoder.decode(value, { stream: true }), buffer, eventType)
        buffer = result.buffer
        eventType = result.eventType
        for (const { event, data } of result.events) {
          messageEl = this.handleSSEEvent(event, data, messageEl)
        }
      }

      // Flush any remaining buffered data
      const final = parseSSEChunk("\n", buffer, eventType)
      for (const { event, data } of final.events) {
        messageEl = this.handleSSEEvent(event, data, messageEl)
      }
    } catch (error) {
      console.error("Stream error:", error)
      if (messageEl) {
        messageEl.insertAdjacentHTML("beforeend",
          '<div class="text-bridge text-sm mt-2">Connection lost. Response may be incomplete.</div>')
      }
    } finally {
      this.isStreaming = false
      this.hideLoading()
      this.enableInput()
      this.scrollToBottom()
      this.reloadTwitterWidgets()
    }
  }

  handleSSEEvent(type, data, messageEl) {
    switch (type) {
      case "chunk":
        if (!messageEl) {
          messageEl = this.createStreamingMessage()
        }
        this.appendChunk(messageEl, data.content)
        break

      case "tool_start":
        if (!messageEl) {
          messageEl = this.createStreamingMessage()
        }
        this.showToolCard(messageEl, data)
        break

      case "tool_execute":
        // Admin-only: tool input details (rendered by controller only for admins)
        break

      case "tool_result":
        if (messageEl) {
          this.completeToolCard(messageEl, data)
        }
        break

      case "done":
        if (messageEl && data.html) {
          // Replace streaming content with server-rendered HTML (has citations, embeds)
          messageEl.outerHTML = data.html
        }
        break

      case "error":
        if (!messageEl) {
          messageEl = this.createStreamingMessage()
        }
        messageEl.insertAdjacentHTML("beforeend",
          `<div class="text-bridge text-sm mt-2 bg-bridge/10 rounded p-2 font-mono whitespace-pre-wrap">${this.escapeHtml(data.message)}</div>`)
        break

      default:
        // Unknown event type — ignore
        break
    }
    return messageEl
  }

  createStreamingMessage() {
    this.streamingContent = ""
    const wrapper = document.createElement("div")
    wrapper.className = "chat-message text-earth-dark streaming-message"
    wrapper.innerHTML = '<div class="streaming-text"></div><div class="streaming-tools"></div>'
    this.messagesTarget.appendChild(wrapper)
    return wrapper
  }

  appendChunk(el, text) {
    const textContainer = el.querySelector(".streaming-text")
    if (textContainer) {
      this.streamingContent = (this.streamingContent || "") + text
      textContainer.innerHTML = marked.parse(this.streamingContent)
    }
  }

  showToolCard(el, data) {
    const toolsContainer = el.querySelector(".streaming-tools")
    if (!toolsContainer) return

    const card = document.createElement("div")
    card.className = "text-xs text-hills mt-1 flex items-center gap-1"
    card.dataset.toolName = data.name
    card.innerHTML = `
      <svg class="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
      </svg>
      <span>${this.escapeHtml(data.display_name || data.name)}</span>
    `
    toolsContainer.appendChild(card)
  }

  completeToolCard(el, data) {
    const toolsContainer = el.querySelector(".streaming-tools")
    if (!toolsContainer) return

    const card = toolsContainer.querySelector(`[data-tool-name="${data.name}"]`)
    if (card) {
      card.innerHTML = `
        <svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path>
        </svg>
        <span>${this.escapeHtml(data.summary || data.name)}</span>
        <span class="text-hills/60">${data.duration_ms}ms</span>
      `
    }
  }

  // ─── Shared helpers ───

  setPrompt(event) {
    const prompt = event.currentTarget.dataset.prompt
    this.inputTarget.value = prompt
    this.inputTarget.focus()
  }

  appendUserMessage(content) {
    const userInitial = document.querySelector('[data-user-initial]')?.dataset.userInitial || 'U'

    const messageHtml = `
      <div class="flex gap-3 flex-row-reverse">
        <div class="w-8 h-8 bg-bridge rounded-full flex items-center justify-center flex-shrink-0">
          <span class="text-white text-sm font-medium">${userInitial}</span>
        </div>
        <div class="max-w-[70%] bg-bridge text-white rounded-2xl rounded-tr-none px-4 py-3">
          <div class="prose prose-sm prose-invert max-w-none">
            <div>${this.escapeHtml(content)}</div>
          </div>
        </div>
      </div>
    `

    this.messagesTarget.insertAdjacentHTML('beforeend', messageHtml)
    this.scrollToBottom()
  }

  showLoading() {
    if (this.hasLoadingTarget && this.hasMessagesTarget) {
      // Move loading indicator to the end of messages
      this.messagesTarget.appendChild(this.loadingTarget)
      this.loadingTarget.classList.remove('hidden')
      this.scrollToBottom()
    }
  }

  hideLoading() {
    if (this.hasLoadingTarget) {
      this.loadingTarget.classList.add('hidden')
    }
  }

  disableInput() {
    if (this.hasInputTarget) {
      this.inputTarget.disabled = true
    }
    if (this.hasSubmitButtonTarget) {
      this.submitButtonTarget.disabled = true
      this.submitButtonTarget.classList.add('opacity-50', 'cursor-not-allowed')
    }
  }

  enableInput() {
    if (this.hasInputTarget) {
      this.inputTarget.disabled = false
      this.inputTarget.focus()
    }
    if (this.hasSubmitButtonTarget) {
      this.submitButtonTarget.disabled = false
      this.submitButtonTarget.classList.remove('opacity-50', 'cursor-not-allowed')
    }
  }

  scrollToBottom() {
    if (this.hasMessagesTarget) {
      this.messagesTarget.scrollTo({
        top: this.messagesTarget.scrollHeight,
        behavior: 'smooth'
      })
    }
  }

  escapeHtml(text) {
    const div = document.createElement('div')
    div.textContent = text
    return div.innerHTML
  }

  // Reload Twitter widgets after Turbo Stream updates
  reloadTwitterWidgets() {
    const loadWidgets = () => {
      const target = this.hasMessagesTarget ? this.messagesTarget : document.body
      const blockquotes = target.querySelectorAll('blockquote.twitter-tweet')
      if (blockquotes.length === 0) return

      console.log('[Twitter] Loading widgets for', blockquotes.length, 'tweets')
      window.twttr.widgets.load(target)

      // Poll for rendered iframes and adjust heights
      this.pollForRenderedTweets()
    }

    // If twttr is ready, use it
    if (window.twttr && window.twttr.widgets) {
      this._trackedTimeout(loadWidgets, 100)
    } else if (window.twttr && window.twttr.ready) {
      window.twttr.ready(loadWidgets)
    } else {
      // twttr not loaded at all - poll for it
      console.log('[Twitter] Waiting for twttr to load...')
      let attempts = 0
      if (this._pendingInterval) clearInterval(this._pendingInterval)
      this._pendingInterval = setInterval(() => {
        attempts++
        if (window.twttr && window.twttr.widgets) {
          clearInterval(this._pendingInterval)
          this._pendingInterval = null
          loadWidgets()
        } else if (attempts > 50) {
          clearInterval(this._pendingInterval)
          this._pendingInterval = null
          console.log('[Twitter] Gave up waiting for twttr')
        }
      }, 100)
    }
  }

  // Poll for rendered tweet iframes and adjust wrapper heights
  pollForRenderedTweets() {
    const scale = 0.6
    let attempts = 0

    const checkAndAdjust = () => {
      attempts++
      const wrappers = document.querySelectorAll('.tweet-embed-wrapper')
      let allAdjusted = true

      wrappers.forEach(wrapper => {
        if (wrapper.dataset.heightAdjusted) return

        // Try multiple selectors - Twitter iframe might have different classes
        const iframe = wrapper.querySelector('iframe.twitter-tweet-rendered') ||
                       wrapper.querySelector('.twitter-tweet-rendered') ||
                       wrapper.querySelector('iframe')
        if (iframe && iframe.offsetHeight > 0) {
          // Calculate how much space is wasted by scaling (40% of original height)
          const wastedSpace = iframe.offsetHeight * (1 - scale)
          iframe.style.marginBottom = `-${wastedSpace}px`
          wrapper.dataset.heightAdjusted = 'true'
          console.log('[Twitter] Adjusted margin:', iframe.offsetHeight, 'wasted:', wastedSpace)
        } else {
          allAdjusted = false
        }
      })

      // Keep polling until all tweets are adjusted or timeout
      if (!allAdjusted && attempts < 50) {
        this._trackedTimeout(checkAndAdjust, 200)
      }
    }

    // Start polling after a short delay
    this._trackedTimeout(checkAndAdjust, 500)
  }

  showSignupModal() {
    const modal = document.getElementById('complete-signup-modal')
    if (modal) {
      modal.classList.remove('hidden')
      this.disableInput()
      if (this.hasInputTarget) {
        this.inputTarget.placeholder = "Complete signup to continue chatting..."
      }
    }
  }

  // Store message and show signup modal - message will be sent after signup
  sendMessageWithSignupGate(content) {
    // Store the message content - will be sent after signup completes
    this.pendingMessageContent = content

    // Also store in sessionStorage as backup (in case of redirect/refresh)
    sessionStorage.setItem('pendingChatMessage', JSON.stringify({
      content: content,
      conversationId: this.conversationIdValue
    }))

    // Show user message immediately in the UI
    this.appendUserMessage(content)

    // Clear input
    this.inputTarget.value = ""

    // Show signup modal
    this.showSignupModal()
  }

  // Called after signup completes - send the pending message
  completePendingMessage() {
    const modal = document.getElementById('complete-signup-modal')
    if (modal) {
      modal.classList.add('hidden')
    }

    // Update needsPassword so future messages go through normally
    const homeChatContainer = this.element.closest('[data-home-chat-needs-password-value]')
    if (homeChatContainer) {
      homeChatContainer.dataset.homeChatNeedsPasswordValue = 'false'
    }

    // Now send the pending message via streaming
    if (this.pendingMessageContent) {
      const content = this.pendingMessageContent
      this.pendingMessageContent = null
      sessionStorage.removeItem('pendingChatMessage')
      this.submitStream(content)
    } else {
      this.enableInput()
    }

    if (this.hasInputTarget) {
      this.inputTarget.placeholder = "Type a message..."
    }
  }

  // Called when Turbo Stream updates the DOM
  messagesTargetConnected() {
    // Don't hide loading if we're still fetching the initial greeting
    if (!this.fetchingGreeting) {
      this.hideLoading()
      this.enableInput()
    }
    this.scrollToBottom()
  }
}
