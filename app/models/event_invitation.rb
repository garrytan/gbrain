class EventInvitation < ApplicationRecord
  STATUSES = %w[awaiting_reply confirmed declined].freeze

  belongs_to :event
  belongs_to :user

  validates :status, inclusion: { in: STATUSES }

  scope :awaiting_reply, -> { where(status: "awaiting_reply") }
  scope :confirmed, -> { where(status: "confirmed") }
  scope :declined, -> { where(status: "declined") }

  def confirm!
    update!(
      status: "confirmed",
      responded_at: Time.current,
      confirmed_at: Time.current
    )
  end

  def decline!
    update!(
      status: "declined",
      responded_at: Time.current,
      declined_at: Time.current
    )
  end
end
