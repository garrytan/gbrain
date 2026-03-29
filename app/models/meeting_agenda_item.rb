class MeetingAgendaItem < ApplicationRecord
  # == Data Documentation ==
  # MeetingAgendaItem.
  #
  # == Status Lifecycle ==
  # scheduled | active | voted | tabled | continued
  #
  # == Key Columns ==
  # meeting_id: integer.
  # channel_id: integer (nullable).
  # number: string (nullable).
  # title: string.
  # description: text (nullable).
  # summary: text (nullable).
  # status: string.
  # featured: boolean (nullable).
  # metadata: jsonb (nullable).

  belongs_to :meeting
  belongs_to :channel, optional: true
  has_many :meeting_events, dependent: :destroy
  has_many :meeting_agenda_item_interests, dependent: :destroy
  has_many :interested_users, through: :meeting_agenda_item_interests, source: :user

  STATUSES = %w[scheduled active voted tabled continued].freeze

  validates :title, presence: true
  validates :status, inclusion: { in: STATUSES }

  scope :featured, -> { where(featured: true) }
  scope :active, -> { where(status: "active") }

  def motions
    meeting_events.where(entry_type: "motion")
  end

  # Tweet-ready text for sharing
  def share_text
    body_name = meeting.display_body_name
    text = "#{body_name}: #{title}"
    text = "#{text} — #{summary}" if summary.present?
    text.truncate(260)
  end
end
