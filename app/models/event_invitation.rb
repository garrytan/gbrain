class EventInvitation < ApplicationRecord
  # == Data Documentation ==
  # EventInvitation.
  #
  # == Status Lifecycle ==
  # awaiting_reply | confirmed | declined
  #
  # == Key Columns ==
  # event_id: integer.
  # user_id: integer.
  # status: string.
  # invited_at: datetime (nullable).
  # responded_at: datetime (nullable).
  # confirmed_at: datetime (nullable).
  # declined_at: datetime (nullable).
  # payment_status: string — "unpaid" | "paid" | "refunded" for ticketed events. Defaults to "unpaid".
  # actblue_receipt_id: string (nullable, unique) — ActBlue orderNumber, backs payment idempotency.
  # actblue_tier_name: string (nullable) — resolved tier name at time of payment, or "Custom" for unmatched amounts.
  # paid_at: datetime (nullable) — when mark_paid! recorded the ActBlue contribution.
  # amount_cents: integer (nullable) — dollar amount in cents, copied from lineitems[0].amount on the webhook.
  # seats: integer (default 1, not null) — how many people this invitation represents. For multi-ticket
  #   purchases an admin bumps this via the review UI. Counts use sum(:seats), not count(*).
  # needs_review: boolean (default false, not null) — moderation flag orthogonal to status. Set by the
  #   ActBlue processor when it can't auto-confirm (non-member, shadow, custom amount, at capacity, repeat
  #   purchase). Cleared by admin action in the review UI. Indexed partial on true.
  # review_reason: string (nullable) — one of REVIEW_REASONS. Drives the review UI and explains WHY the
  #   row needs attention. Machine-readable so the view formats the human copy.

  STATUSES = %w[awaiting_reply confirmed declined].freeze
  PAYMENT_STATUSES = %w[unpaid paid refunded].freeze
  REVIEW_REASONS = %w[shadow_user non_member custom_amount at_capacity repeat_purchase].freeze
  RSVP_TOKEN_EXPIRY = 30.days

  belongs_to :event
  belongs_to :user
  has_many :user_emails, dependent: :nullify

  validates :status, inclusion: { in: STATUSES }
  validates :payment_status, inclusion: { in: PAYMENT_STATUSES }
  validates :review_reason, inclusion: { in: REVIEW_REASONS }, allow_nil: true
  validates :seats, numericality: { only_integer: true, greater_than_or_equal_to: 1, less_than_or_equal_to: 100 }

  scope :awaiting_reply, -> { where(status: "awaiting_reply") }
  scope :confirmed, -> { where(status: "confirmed") }
  scope :declined, -> { where(status: "declined") }
  scope :paid, -> { where(payment_status: "paid") }
  scope :needs_review, -> { where(needs_review: true) }

  def paid?
    payment_status == "paid"
  end

  def mark_paid!(receipt_id:, amount_cents:, tier_name: nil)
    update!(
      payment_status: "paid",
      actblue_receipt_id: receipt_id,
      amount_cents: amount_cents,
      actblue_tier_name: tier_name,
      paid_at: Time.current
    )
  end

  def confirm!
    return if status == "confirmed"
    update!(
      status: "confirmed",
      responded_at: Time.current,
      confirmed_at: Time.current
    )
  end

  def decline!
    return if status == "declined"
    update!(
      status: "declined",
      responded_at: Time.current,
      declined_at: Time.current
    )
  end

  def reopen!
    update!(
      status: "awaiting_reply",
      responded_at: nil,
      confirmed_at: nil,
      declined_at: nil
    )
  end

  # Flag for admin review with a specific reason. Idempotent — calling twice
  # with the same reason is a no-op; calling with a different reason overwrites
  # (admin sees the most recent reason the processor surfaced).
  def flag_for_review!(reason)
    raise ArgumentError, "unknown review reason: #{reason}" unless REVIEW_REASONS.include?(reason.to_s)
    update!(needs_review: true, review_reason: reason.to_s)
  end

  # Record the reason a paid invitation was non-standard (shadow user, custom
  # amount) without putting it into the admin's Needs Review queue. The pill
  # on the attendees row stays informational via review_reason; needs_review
  # stays false so it doesn't noise up the triage section.
  #
  # First-write-wins on review_reason — a second webhook that classifies the
  # same row differently is logged but does NOT overwrite the original label,
  # so the audit trail of "how did this person end up as an attendee" stays
  # stable.
  def tag_reason_without_flag!(reason)
    raise ArgumentError, "unknown review reason: #{reason}" unless REVIEW_REASONS.include?(reason.to_s)
    if review_reason.present? && review_reason != reason.to_s
      Rails.logger.info("[EventInvitation##{id}] tag_reason_without_flag! ignoring #{reason} — existing reason=#{review_reason}")
      update!(needs_review: false) if needs_review?
      return
    end
    update!(needs_review: false, review_reason: reason.to_s)
  end

  # Clear the review flag. Called by admin Confirm/Decline actions.
  def clear_review!
    return unless needs_review?
    update!(needs_review: false, review_reason: nil)
  end

  # Returns the status of the most recent UserEmail for display in admin UI
  def latest_email_status
    user_emails.order(created_at: :desc).pick(:status)
  end

  # Returns the error message of the most recent failed UserEmail
  def latest_email_error
    user_emails.where(status: "failed").order(created_at: :desc).pick(:error_message)
  end

  # Generate a signed token encoding user_id and event_id
  def self.generate_rsvp_token(user_id:, event_id:)
    verifier.generate({ user_id: user_id, event_id: event_id }, expires_in: RSVP_TOKEN_EXPIRY)
  end

  # Verify and decode a token. Returns {user_id:, event_id:} hash or nil.
  def self.verify_rsvp_token(token)
    payload = verifier.verified(token)
    return nil unless payload.is_a?(Hash) && payload["user_id"] && payload["event_id"]
    { user_id: payload["user_id"], event_id: payload["event_id"] }
  rescue ActiveSupport::MessageVerifier::InvalidSignature
    nil
  end

  def self.verifier
    Rails.application.message_verifier("event_rsvp")
  end
  private_class_method :verifier
end
