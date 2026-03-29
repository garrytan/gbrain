class EventMeetingEmail < ApplicationRecord
  # == Data Documentation ==
  # EventMeetingEmail.
  #
  # == Status Lifecycle ==
  # draft | approved | sending | sent | failed | skipped | bounced
  #
  # == Key Columns ==
  # event_id: integer.
  # event_meeting_group_id: integer.
  # user_id: integer.
  # subject: string (nullable).
  # status: string (nullable).
  # error_message: string (nullable).
  # sent_at: datetime (nullable).
  # sent_message_id: string (nullable).

  include EmailSendable

  STATUSES = %w[draft approved sending sent failed skipped bounced].freeze

  belongs_to :event
  belongs_to :event_meeting_group
  belongs_to :user

  validates :status, inclusion: { in: STATUSES }

  scope :draft, -> { where(status: "draft") }
  scope :approved, -> { where(status: "approved") }
  scope :sending, -> { where(status: "sending") }
  scope :sent, -> { where(status: "sent") }
  scope :failed, -> { where(status: "failed") }
end
