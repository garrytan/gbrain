class MeetingEvent < ApplicationRecord
  belongs_to :meeting
  belongs_to :person, optional: true
  belongs_to :meeting_agenda_item, optional: true
  belongs_to :moved_by, class_name: "Person", optional: true
  belongs_to :seconded_by, class_name: "Person", optional: true

  has_many :meeting_vote_tallies, dependent: :destroy

  ENTRY_TYPES = %w[procedural speech presentation motion public_comment staff_report].freeze
  MOTION_RESULTS = %w[passed failed withdrawn tabled].freeze

  validates :body, presence: true
  validates :entry_type, inclusion: { in: ENTRY_TYPES }
  validates :motion_result, inclusion: { in: MOTION_RESULTS }, allow_nil: true

  scope :chronological, -> { order(:occurred_at) }
  scope :motions, -> { where(entry_type: "motion") }

  def motion?
    entry_type == "motion"
  end
end
