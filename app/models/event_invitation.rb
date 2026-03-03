class EventInvitation < ApplicationRecord
  STATUSES = %w[awaiting_reply confirmed declined].freeze
  RSVP_TOKEN_EXPIRY = 30.days
  DRIP_STEPS = 3

  belongs_to :event
  belongs_to :user
  has_many :user_emails, dependent: :nullify

  validates :status, inclusion: { in: STATUSES }

  scope :awaiting_reply, -> { where(status: "awaiting_reply") }
  scope :confirmed, -> { where(status: "confirmed") }
  scope :declined, -> { where(status: "declined") }
  scope :needs_drip, -> {
    awaiting_reply
      .where("next_drip_at <= ?", Time.current)
      .where("drip_step < ?", DRIP_STEPS)
  }

  def confirm!
    return if status == "confirmed"
    update!(
      status: "confirmed",
      responded_at: Time.current,
      confirmed_at: Time.current,
      next_drip_at: nil
    )
  end

  def decline!
    return if status == "declined"
    update!(
      status: "declined",
      responded_at: Time.current,
      declined_at: Time.current,
      next_drip_at: nil
    )
  end

  def reopen!
    update!(
      status: "awaiting_reply",
      responded_at: nil,
      confirmed_at: nil,
      declined_at: nil,
      next_drip_at: nil
    )
  end

  def start_drip!(interval_days)
    update!(
      drip_step: 1,
      last_drip_at: Time.current,
      next_drip_at: interval_days.days.from_now,
      invited_at: Time.current
    )
  end

  def advance_drip!(interval_days)
    new_step = drip_step + 1
    update!(
      drip_step: new_step,
      last_drip_at: Time.current,
      next_drip_at: new_step >= DRIP_STEPS ? nil : interval_days.days.from_now
    )
  end

  def drip_complete?
    drip_step >= DRIP_STEPS
  end

  def in_drip?
    drip_step > 0 && next_drip_at.present?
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
