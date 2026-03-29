class EventMeetingGroup < ApplicationRecord
  # == Data Documentation ==
  # EventMeetingGroup.
  #
  # == Key Columns ==
  # event_id: integer.
  # name: string.
  # connection_theme: text (nullable).
  # talking_points: jsonb (nullable).
  # member_profiles: jsonb (nullable).
  # position: integer (nullable).
  # meeting_area: integer (nullable).

  belongs_to :event
  has_many :event_meeting_emails, dependent: :destroy

  validates :name, presence: true

  # Guard against double-serialized jsonb (string stored inside jsonb column)
  # or corrupted JSON from truncated streaming responses
  def member_profiles
    val = super
    return val || [] unless val.is_a?(String)
    JSON.parse(val)
  rescue JSON::ParserError
    []
  end

  def talking_points
    val = super
    return val || [] unless val.is_a?(String)
    JSON.parse(val)
  rescue JSON::ParserError
    []
  end

  def users
    user_ids = member_profiles.map { |p| p["user_id"] || p[:user_id] }
    User.where(id: user_ids)
  end

  def other_members(exclude_user_id)
    member_profiles.reject { |p| (p["user_id"] || p[:user_id]) == exclude_user_id }
  end
end
