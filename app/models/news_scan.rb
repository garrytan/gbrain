# Represents one cron run of the Story Finder pipeline.
# Each scan searches Exa for all active channels, then has Sonnet
# cluster results into scored story pitches with editorial briefs.
#
# State machine:
#   pending → searching → clustering → complete
#                 │              │
#                 └──── failed ──┘
#
# "complete" means the scan finished (possibly with partial failures).
# "failed" means the entire pipeline crashed.
# Per-channel errors are logged in error_message but don't fail the scan.
class NewsScan < ApplicationRecord
  belongs_to :channel, optional: true  # nil = cron scan (all channels), set = single-channel admin scan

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
