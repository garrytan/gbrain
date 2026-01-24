import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["messages", "form", "input", "loading", "submitButton"]
  static values = { conversationId: Number, needsGreeting: String }

  // Track user message count for signup gating
  userMessageCount = 0

  connect() {
    this.scrollToBottom()

    // Watch for new messages being added and auto-scroll
    if (this.hasMessagesTarget) {
      this.observer = new MutationObserver(() => {
        this.scrollToBottom()
      })
      this.observer.observe(this.messagesTarget, { childList: true, subtree: true })
    }

    // Lazy-load greeting for new conversations
    if (this.needsGreetingValue === "true") {
      this.fetchGreeting()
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
        // Show signup modal instead of sending message
        this.showSignupModal()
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
