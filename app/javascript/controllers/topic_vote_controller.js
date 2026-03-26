import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["button", "arrow", "count"]
  static values = { id: Number, voted: Boolean, count: Number }

  toggle() {
    const wasVoted = this.votedValue
    const newVoted = !wasVoted
    const newCount = newVoted ? this.countValue + 1 : this.countValue - 1

    // Optimistic UI update
    this.votedValue = newVoted
    this.countValue = newCount
    this.render()

    const token = document.querySelector('meta[name="csrf-token"]')?.content
    const url = `/action_group_topics/${this.idValue}/${newVoted ? "vote" : "unvote"}`
    const method = newVoted ? "POST" : "DELETE"

    fetch(url, {
      method: method,
      headers: {
        "X-CSRF-Token": token,
        "Accept": "application/json"
      }
    })
      .then(r => {
        if (!r.ok) throw new Error("Server error")
        return r.json()
      })
      .then(data => {
        this.votedValue = data.voted
        this.countValue = data.upvotes_count
        this.render()
      })
      .catch(() => {
        // Revert on error
        this.votedValue = wasVoted
        this.countValue = wasVoted ? newCount + 1 : newCount - 1
        this.render()
      })
  }

  render() {
    const voted = this.votedValue
    this.arrowTarget.textContent = voted ? "▲" : "△"
    this.arrowTarget.className = `text-lg leading-none ${voted ? "text-bridge" : "text-hills"}`
    this.countTarget.textContent = this.countValue
    this.countTarget.className = `text-sm ${voted ? "text-bridge font-semibold" : "text-hills"}`
  }
}
