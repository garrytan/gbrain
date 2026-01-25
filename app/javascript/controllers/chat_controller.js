import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["messages", "form", "input", "loading", "submitButton"]
  static values = { conversationId: Number, needsGreeting: String }

  // Track user message count for signup gating
  userMessageCount = 0

  // Store pending message content while signup modal is open
  pendingMessageContent = null

  connect() {
    this.scrollToBottom()

    // Watch for new messages being added and auto-scroll
    if (this.hasMessagesTarget) {
      this.observer = new MutationObserver(() => {
        this.scrollToBottom()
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

      // Show the user's message and send it
      this.appendUserMessage(content)
      this.showLoading()
      this.disableInput()

      const formData = new FormData(this.formTarget)
      formData.set("content", content)

      fetch(this.formTarget.action, {
        method: "POST",
        body: formData,
        headers: {
          "Accept": "text/vnd.turbo-stream.html"
        }
      })
      .then(response => response.text())
      .then(html => {
        Turbo.renderStreamMessage(html)
        this.hideLoading()
        this.enableInput()
        this.scrollToBottom()
        this.reloadTwitterWidgets()
      })
      .catch(error => {
        console.error("Chat error:", error)
        this.hideLoading()
        this.enableInput()
      })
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
        // Send message in background, then show signup modal
        this.sendMessageWithSignupGate(content)
        return
      }
      this.userMessageCount++
    }

    // Show user message immediately
    this.appendUserMessage(content)

    // Clear input and show loading
    this.inputTarget.value = ""
    this.showLoading()
    this.disableInput()

    // Submit form via fetch with Turbo Stream
    const formData = new FormData(this.formTarget)
    formData.set("content", content)

    fetch(this.formTarget.action, {
      method: "POST",
      body: formData,
      headers: {
        "Accept": "text/vnd.turbo-stream.html"
      }
    })
    .then(response => response.text())
    .then(html => {
      Turbo.renderStreamMessage(html)
      this.hideLoading()
      this.enableInput()
      this.scrollToBottom()
      this.reloadTwitterWidgets()
    })
    .catch(error => {
      console.error("Chat error:", error)
      this.hideLoading()
      this.enableInput()
    })
  }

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
      setTimeout(loadWidgets, 100)
    } else if (window.twttr && window.twttr.ready) {
      window.twttr.ready(loadWidgets)
    } else {
      // twttr not loaded at all - poll for it
      console.log('[Twitter] Waiting for twttr to load...')
      let attempts = 0
      const checkTwttr = setInterval(() => {
        attempts++
        if (window.twttr && window.twttr.widgets) {
          clearInterval(checkTwttr)
          loadWidgets()
        } else if (attempts > 50) {
          clearInterval(checkTwttr)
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
        setTimeout(checkAndAdjust, 200)
      }
    }

    // Start polling after a short delay
    setTimeout(checkAndAdjust, 500)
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

    // Now send the pending message
    if (this.pendingMessageContent) {
      const content = this.pendingMessageContent
      this.pendingMessageContent = null
      sessionStorage.removeItem('pendingChatMessage')  // Clear backup

      // Show loading and send
      this.showLoading()
      this.disableInput()

      const formData = new FormData(this.formTarget)
      formData.set("content", content)

      fetch(this.formTarget.action, {
        method: "POST",
        body: formData,
        headers: {
          "Accept": "text/vnd.turbo-stream.html"
        }
      })
      .then(response => response.text())
      .then(html => {
        Turbo.renderStreamMessage(html)
        this.hideLoading()
        this.enableInput()
        this.scrollToBottom()
        this.reloadTwitterWidgets()
      })
      .catch(error => {
        console.error("Chat error:", error)
        this.hideLoading()
        this.enableInput()
      })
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
