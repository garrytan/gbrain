class MeetingParticipant < ApplicationRecord
  # == Data Documentation ==
  # MeetingParticipant.
  #
  # == Key Columns ==
  # meeting_id: integer.
  # person_id: integer.
  # role: string.
  # title: string (nullable).
  # present: boolean (nullable).

  belongs_to :meeting
  belongs_to :person

  ROLES = %w[commissioner chair staff public].freeze

  validates :role, inclusion: { in: ROLES }
  validates :person_id, uniqueness: { scope: :meeting_id }
end
