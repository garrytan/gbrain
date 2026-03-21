class MeetingChatMessage < ApplicationRecord
  belongs_to :meeting
  belongs_to :meeting_broadcast, optional: true
  belongs_to :user

  validates :body, presence: true, length: { maximum: 500 }
  validates :username, presence: true

  scope :recent, -> { order(occurred_at: :desc).limit(200) }
end
