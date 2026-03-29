class MeetingVoteTally < ApplicationRecord
  # == Data Documentation ==
  # MeetingVoteTally.
  #
  # == Key Columns ==
  # meeting_event_id: integer.
  # person_id: integer.
  # vote: string.

  belongs_to :meeting_event
  belongs_to :person

  VOTES = %w[aye nay abstain absent recused].freeze

  validates :vote, inclusion: { in: VOTES }
  validates :person_id, uniqueness: { scope: :meeting_event_id }

  delegate :meeting, to: :meeting_event
end
