# Individual article found by Exa search during a news scan.
# Stores the Exa-returned text and summary for Sonnet clustering.
# Deduped by URL within a 7-day window across scans.
class NewsScanArticle < ApplicationRecord
  # == Data Documentation ==
  # NewsScanArticle.
  #
  # == Key Columns ==
  # news_scan_id: integer.
  # channel_id: integer (nullable).
  # url: string.
  # title: string (nullable).
  # author: string (nullable).
  # published_date: datetime (nullable).
  # image_url: string (nullable).
  # exa_summary: text (nullable).
  # exa_text: text (nullable).
  # story_id: integer (nullable).

  belongs_to :news_scan
  belongs_to :channel, optional: true  # nil for story-targeted search articles
  belongs_to :story, optional: true    # set for story-targeted search articles

  validates :url, presence: true
  validates :url, uniqueness: { scope: :news_scan_id }

  scope :for_channel, ->(channel) { where(channel: channel) }
  scope :recent, -> { order(created_at: :desc) }

  # Check if this URL was seen in any scan from the last 7 days.
  # Used for dedup during Phase 1 article insertion.
  def self.url_seen_recently?(url, window: 7.days)
    where(url: url)
      .where("created_at > ?", window.ago)
      .exists?
  end

  # Domain extracted from URL for display
  def domain
    URI.parse(url).host&.sub(/\Awww\./, "")
  rescue URI::InvalidURIError
    url
  end
end
