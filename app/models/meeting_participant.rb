class MeetingParticipant < ApplicationRecord
  belongs_to :meeting
  belongs_to :person

  ROLES = %w[commissioner chair staff public].freeze

  validates :role, inclusion: { in: ROLES }
  validates :person_id, uniqueness: { scope: :meeting_id }
end
