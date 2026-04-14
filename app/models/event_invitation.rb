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

  STATUSES = %w[awaiting_reply confirmed declined].freeze
  PAYMENT_STATUSES = %w[unpaid paid refunded].freeze
  RSVP_TOKEN_EXPIRY = 30.days

  belongs_to :event
  belongs_to :user
  has_many :user_emails, dependent: :nullify

  validates :status, inclusion: { in: STATUSES }
  validates :payment_status, inclusion: { in: PAYMENT_STATUSES }

  scope :awaiting_reply, -> { where(status: "awaiting_reply") }
  scope :confirmed, -> { where(status: "confirmed") }
  scope :declined, -> { where(status: "declined") }
  scope :paid, -> { where(payment_status: "paid") }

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
