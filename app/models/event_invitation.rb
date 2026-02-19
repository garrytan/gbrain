class EventInvitation < ApplicationRecord
  STATUSES = %w[awaiting_reply confirmed declined].freeze
  RSVP_TOKEN_EXPIRY = 30.days

  belongs_to :event
  belongs_to :user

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
