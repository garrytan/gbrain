# Sonnet-generated story cluster from a news scan.
# Groups related articles into a story angle with a scored editorial pitch.
#
# Key fields:
#   worthiness_score (0-100) — auto-dismissed below 40
#   why_interesting          — 1-2 sentences shown on admin card
#   editorial_brief          — LLM's full editorial suggestion (expandable "LLM Brief")
#   article_ids (JSONB)      — array of NewsScanArticle IDs in this cluster
#   evidence_preview (JSONB) — [{title, url, date, key_quote}] for quick scanning
class NewsScanCluster < ApplicationRecord
  belongs_to :news_scan
  belongs_to :channel
  belongs_to :post, optional: true

  validates :headline, presence: true

  scope :for_channel, ->(channel) { where(channel: channel) }
  scope :visible, -> { where(dismissed: false) }
  scope :by_score, -> { order(worthiness_score: :desc) }

  # Load the actual article records from the JSONB article_ids array
  def articles
    return NewsScanArticle.none if article_ids.blank?
    NewsScanArticle.where(id: article_ids)
  end

  # All article URLs for this cluster (used by composer [+] button)
  def article_urls
    articles.pluck(:url)
  end

  # Score color for UI display
  def score_color
    case worthiness_score
    when 80..100 then "green"
    when 50..79  then "yellow"
    when 40..49  then "dim"
    else              "hidden"
    end
  end
end
