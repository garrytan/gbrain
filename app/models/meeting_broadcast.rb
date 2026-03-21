class MeetingBroadcast < ApplicationRecord
  belongs_to :meeting
  has_many :meeting_chat_messages, dependent: :destroy

  scope :live, -> { where.not(live_at: nil).where(ended_live_at: nil) }
  scope :ended, -> { where.not(live_at: nil).where.not(ended_live_at: nil) }

  def live?
    live_at.present? && ended_live_at.nil?
  end

  def recorded?
    live_at.present? && ended_live_at.present?
  end

  def watchable?
    video_url.present?
  end

  # Live stream while broadcasting, recording after
  def video_url
    live? ? stream_url : recording_url
  end
end
