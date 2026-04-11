class EventWaitlistEntry < ApplicationRecord
  # == Data Documentation ==
  # Tracks users who joined the waitlist for an event via email CTA.
  # Created when a member clicks "Add me to the waitlist" in a waitlist invite email.
  # Token-based, no login required.
  #
  # event_id: FK → Event. The event this waitlist entry is for.
  # user_id: FK → User. The user who joined the waitlist.
  # Unique index on [event_id, user_id] — one entry per user per event.

  WAITLIST_TOKEN_EXPIRY = 30.days

  belongs_to :event
  belongs_to :user

  validates :user_id, uniqueness: { scope: :event_id }

  # Generate a signed token encoding user_id and event_id
  def self.generate_waitlist_token(user_id:, event_id:)
    verifier.generate({ user_id: user_id, event_id: event_id }, expires_in: WAITLIST_TOKEN_EXPIRY)
  end

  # Verify and decode a token. Returns {user_id:, event_id:} hash or nil.
  def self.verify_waitlist_token(token)
    payload = verifier.verified(token)
    return nil unless payload.is_a?(Hash) && payload["user_id"] && payload["event_id"]
    { user_id: payload["user_id"], event_id: payload["event_id"] }
  rescue ActiveSupport::MessageVerifier::InvalidSignature
    nil
  end

  def self.verifier
    Rails.application.message_verifier("event_waitlist")
  end
  private_class_method :verifier
end
