class MeetingEvent < ApplicationRecord
  # == Data Documentation ==
  # MeetingEvent.
  #
  # == Key Columns ==
  # meeting_id: integer.
  # person_id: integer (nullable).
  # meeting_agenda_item_id: integer (nullable).
  # entry_type: string.
  # body: text.
  # speaker_role: string (nullable).
  # motion_result: string (nullable).
  # motion_result_summary: string (nullable).
  # motion_text: text (nullable).
  # moved_by_id: integer (nullable).
  # seconded_by_id: integer (nullable).
  # off_camera: boolean (nullable).
  # related_url: string (nullable).
  # occurred_at: datetime (nullable).
  # metadata: jsonb (nullable).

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
