class Meeting < ApplicationRecord
  # == Data Documentation ==
  # Scheduled meeting for an ActionGroup or Event.
  #
  # == Key Columns ==
  # title: string.
  # body_name: string (nullable).
  # status: string.
  # starts_at: datetime (nullable).
  # ends_at: datetime (nullable).
  # agenda_url: string (nullable).
  # metadata: jsonb (nullable).
  # office_id: integer (nullable).
  # content_source_id: integer (nullable).
  # recap: text (nullable).

  belongs_to :office, optional: true
  belongs_to :content_source, optional: true  # legacy: agenda content source (used by AgendaIngestionService)
  belongs_to :minutes_content_source, class_name: "ContentSource", optional: true
  belongs_to :transcript_content_source, class_name: "ContentSource", optional: true

  has_one :meeting_broadcast, dependent: :destroy
  has_many :meeting_chat_messages
  has_many :meeting_events, dependent: :destroy
  has_many :meeting_agenda_items, dependent: :destroy
  has_many :meeting_participants, dependent: :destroy
  has_many :people, through: :meeting_participants
  has_many :news_scans
  has_many :civic_alerts, dependent: :destroy

  validates :title, presence: true
  validates :status, inclusion: { in: %w[scheduled in_session adjourned] }

  scope :upcoming, -> { where(status: "scheduled").order(starts_at: :asc) }
  scope :in_session, -> { where(status: "in_session") }
  scope :adjourned, -> { where(status: "adjourned") }
  scope :with_live_broadcast, -> { joins(:meeting_broadcast).merge(MeetingBroadcast.live) }

  def broadcast
    meeting_broadcast
  end

  def live?
    meeting_broadcast&.live?
  end

  # Chat feed: chat messages + motion results interleaved
  def chat_feed_items
    chat_msgs = meeting_broadcast&.meeting_chat_messages&.to_a || []
    motions = meeting_events.motions.includes(:person, :moved_by, meeting_vote_tallies: :person).to_a
    (chat_msgs + motions).sort_by { |x| x.occurred_at || Time.at(0) }
  end

  # Minutes feed: all events, no chat
  def minutes_feed_items
    meeting_events.includes(:person, :meeting_agenda_item, :moved_by, meeting_vote_tallies: :person).chronological.to_a
  end

  def active_agenda_item
    meeting_agenda_items.active.first
  end

  # Populate participants from the office's current incumbents.
  # Skips people who are already participants.
  def populate_participants_from_office!
    return unless office

    office.current_incumbents.each do |incumbent|
      next if meeting_participants.exists?(person: incumbent.person)

      meeting_participants.create!(
        person: incumbent.person,
        role: "commissioner",
        title: incumbent.office.title,
        present: false
      )
    end
  end

  # Display name: prefer office title over body_name
  def display_body_name
    office&.title || body_name
  end
end
