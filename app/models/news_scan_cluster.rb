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
  # == Data Documentation ==
  # NewsScanCluster.
  #
  # == Key Columns ==
  # news_scan_id: integer.
  # channel_id: integer (nullable).
  # headline: string.
  # angle: string (nullable).
  # why_interesting: text (nullable).
  # worthiness_score: integer (nullable).
  # article_ids: jsonb (nullable).
  # evidence_preview: jsonb (nullable).
  # editorial_brief: text (nullable).
  # post_id: integer (nullable).
  # dismissed: boolean.
  # story_id: integer (nullable).

  belongs_to :news_scan
  belongs_to :channel, optional: true  # nil for story-targeted (cross-channel) clusters
  belongs_to :story, optional: true    # set for story-targeted clusters
  belongs_to :post, optional: true

  validates :headline, presence: true

  scope :for_channel, ->(channel) { where(channel: channel) }
  scope :for_story, ->(story) { where(story: story) }
  scope :visible, -> { where(dismissed: false) }
  scope :by_score, -> { order(worthiness_score: :desc) }

  # Load the actual article records from the JSONB article_ids array
  def articles
    return NewsScanArticle.none if article_ids.blank?
    NewsScanArticle.where(id: article_ids)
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
