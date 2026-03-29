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

  STATUSES = %w[awaiting_reply confirmed declined].freeze
  RSVP_TOKEN_EXPIRY = 30.days

  belongs_to :event
  belongs_to :user
  has_many :user_emails, dependent: :nullify

  validates :status, inclusion: { in: STATUSES }

  scope :awaiting_reply, -> { where(status: "awaiting_reply") }
  scope :confirmed, -> { where(status: "confirmed") }
  scope :declined, -> { where(status: "declined") }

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
    payload = verifier.verified(token, purpose: nil)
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
