class EventMeetingEmail < ApplicationRecord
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
