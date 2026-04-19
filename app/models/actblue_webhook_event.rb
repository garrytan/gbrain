class ActblueWebhookEvent < ApplicationRecord
  # == Data Documentation ==
  # Durable log of every incoming ActBlue webhook. Written BEFORE processing
  # so that a crashed processor never loses a payload. Admins triage anything
  # that isn't cleanly processed via the needs_attention scope.
  #
  # == match_status values ==
  # unauthorized             — HTTP Basic Auth failed (NOT logged to DB — just 401 + Rails.logger)
  # invalid_payload          — body was not valid JSON
  # skipped_non_approved     — contribution.status != "approved" (refund, failed, test)
  # unmatched_form           — form slug did not resolve to a known event
  # unmatched_no_user        — donor email did not match any user; shadow user created
  # unmatched_non_member     — [legacy, v1.30.3.0+ no longer emitted] non-member donors
  #                             with a matching tier now auto-confirm as paying guests.
  #                             Kept in enum for historical rows.
  # multi_lineitem           — lineitems.length > 1; admin must reconcile manually
  # custom_amount            — amount did not match any configured ticket_tier
  # at_capacity              — event is at capacity; payment recorded, invitation NOT confirmed
  # processed                — happy path: invitation found-or-created, marked paid + confirmed
  # failed                   — processor raised mid-run; see error_message
  #
  # == Key Columns ==
  # event_id: integer (nullable).
  # event_invitation_id: integer (nullable).
  # match_status: string.
  # receipt_id: string (nullable, unique) — ActBlue orderNumber, used for idempotency.
  # donor_email: string (nullable).
  # donor_name: string (nullable).
  # amount_cents: integer (nullable).
  # raw_payload: jsonb — the exact bytes ActBlue sent us.
  # request_headers: jsonb — auth + content-type headers we saw.
  # auth_ok: boolean.
  # received_at: datetime.
  # processed_at: datetime (nullable).
  # resolved_at: datetime (nullable) — admin has triaged.
  # resolved_by_id: integer (nullable) — admin user who triaged.
  # error_message: text (nullable).

  MATCH_STATUSES = %w[
    unauthorized
    invalid_payload
    skipped_non_approved
    unmatched_form
    unmatched_no_user
    unmatched_non_member
    multi_lineitem
    custom_amount
    at_capacity
    processed
    failed
  ].freeze

  # Statuses that are benign / expected and should not clutter the admin inbox.
  BENIGN_STATUSES = %w[processed skipped_non_approved].freeze

  belongs_to :event, optional: true
  belongs_to :event_invitation, optional: true
  belongs_to :resolved_by, class_name: "User", optional: true

  validates :match_status, inclusion: { in: MATCH_STATUSES }
  validates :received_at, presence: true

  scope :recent,           -> { order(received_at: :desc) }
  scope :needs_attention,  -> { where.not(match_status: BENIGN_STATUSES).where(resolved_at: nil) }
  scope :resolved,         -> { where.not(resolved_at: nil) }
  scope :with_status,      ->(status) { where(match_status: status) }

  def resolved?
    resolved_at.present?
  end

  def benign?
    BENIGN_STATUSES.include?(match_status)
  end

  def needs_attention?
    !benign? && !resolved?
  end

  def mark_resolved!(admin_user)
    update!(resolved_at: Time.current, resolved_by: admin_user)
  end
end
