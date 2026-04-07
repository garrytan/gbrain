# Represents one run of the Story Finder pipeline.
#
# Three scan types (discriminated by channel_id / story_id):
#   channel_id nil, story_id nil  → cron scan (all channels)
#   channel_id set, story_id nil  → single-channel admin scan
#   channel_id nil, story_id set  → story-targeted scan
#
# State machine:
#   pending → searching → clustering → complete
#                 │              │
#                 └──── failed ──┘
#
# "complete" means the scan finished (possibly with partial failures).
# "failed" means the entire pipeline crashed.
# Per-channel/story errors are logged in error_message but don't fail the scan.
class NewsScan < ApplicationRecord
  # == Data Documentation ==
  # NewsScan.
  #
  # == Status Lifecycle ==
  # pending | searching | clustering | complete | failed
  #
  # == Key Columns ==
  # status: string.
  # started_at: datetime (nullable).
  # completed_at: datetime (nullable).
  # search_completed_at: datetime (nullable).
  # cluster_completed_at: datetime (nullable).
  # duration_ms: integer (nullable).
  # error_message: text (nullable).
  # channel_count: integer (nullable).
  # article_count: integer (nullable).
  # cluster_count: integer (nullable).
  # channel_id: integer (nullable).
  # story_id: integer (nullable).

  belongs_to :channel, optional: true  # set = single-channel admin scan
  belongs_to :story, optional: true    # set = story-targeted scan
  belongs_to :meeting, optional: true  # set = meeting-sourced story extraction

  has_many :news_scan_articles, dependent: :destroy
  has_many :news_scan_clusters, dependent: :destroy

  STATUSES = %w[pending searching clustering complete failed].freeze
  STALE_THRESHOLD = 15.minutes

  validates :status, inclusion: { in: STATUSES }

  scope :complete, -> { where(status: "complete") }
  scope :recent, -> { order(created_at: :desc) }
  scope :in_progress, -> { where(status: %w[pending searching clustering]) }
  scope :not_stale, -> { where("created_at > ?", STALE_THRESHOLD.ago) }
  scope :active, -> { in_progress.not_stale }
  scope :for_channel, ->(channel) { where(channel: channel) }
  scope :for_story, ->(story) { where(story: story) }
  scope :news_sourced, -> { where(channel_id: nil, meeting_id: nil) }
  scope :meeting_sourced, -> { where.not(meeting_id: nil) }

  def stale?
    status.in?(%w[pending searching clustering]) && created_at < STALE_THRESHOLD.ago
  end

  def searching!
    update!(status: "searching", started_at: Time.current)
  end

  def clustering!
    update!(status: "clustering", search_completed_at: Time.current)
  end

  def complete!
    now = Time.current
    duration = started_at ? ((now - started_at) * 1000).to_i : nil
    update!(
      status: "complete",
      completed_at: now,
      cluster_completed_at: now,
      duration_ms: duration,
      article_count: news_scan_articles.count,
      cluster_count: news_scan_clusters.where(dismissed: false).count
    )
  end

  def failed!(message)
    now = Time.current
    duration = started_at ? ((now - started_at) * 1000).to_i : nil
    update!(
      status: "failed",
      completed_at: now,
      duration_ms: duration,
      error_message: message
    )
  end

  def append_error(message)
    existing = error_message.presence
    new_message = existing ? "#{existing}; #{message}" : message
    update!(error_message: new_message)
  end
end
