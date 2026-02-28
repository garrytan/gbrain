class EventMeetingGroup < ApplicationRecord
  belongs_to :event
  has_many :event_meeting_emails, dependent: :destroy

  validates :name, presence: true

  def users
    user_ids = member_profiles.map { |p| p["user_id"] || p[:user_id] }
    User.where(id: user_ids)
  end

  def other_members(exclude_user_id)
    member_profiles.reject { |p| (p["user_id"] || p[:user_id]) == exclude_user_id }
  end
end
