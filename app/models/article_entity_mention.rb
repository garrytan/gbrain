# Join: links an ArticleAnalysis to an Entity.
# role: "mentioned" (referenced), "subject" (article is about them), "source" (used as data source)
# Sentiment columns denormalized from ArticleAnalysis.entity_sentiments JSONB.

class ArticleEntityMention < ApplicationRecord
  # == Data Documentation ==
  # ArticleEntityMention.
  #
  # == Key Columns ==
  # article_analysis_id: integer.
  # entity_id: integer.
  # role: string (nullable).
  # sentiment: string (nullable).
  # intensity: integer (nullable).
  # evidence: text (nullable).
  # framing: string (nullable).

  belongs_to :article_analysis
  belongs_to :entity

  validates :article_analysis_id, uniqueness: { scope: :entity_id }
  FRAMINGS = %w[praised criticized neutral_subject].freeze

  validates :sentiment, inclusion: { in: %w[positive negative neutral], allow_nil: true }
  validates :framing, inclusion: { in: FRAMINGS, allow_nil: true }
  validates :intensity, numericality: { in: 1..5, allow_nil: true }

  # Backfill sentiment data from entity_sentiments JSONB on completed analyses.
  # Called once after migration, or manually if needed.
  def self.backfill_sentiments!
    updated = 0
    ArticleAnalysis.where(status: "completed").where.not(entity_sentiments: nil).find_each do |analysis|
      sentiments = analysis.entity_sentiments
      next unless sentiments.is_a?(Array) && sentiments.any?

      analysis.article_entity_mentions.includes(:entity).find_each do |mention|
        matched = MentionExtractor.match_sentiment(sentiments, mention.entity.canonical_name)
        next unless matched

        mention.update_columns(
          sentiment: matched["sentiment"],
          intensity: matched["intensity"],
          evidence: matched["evidence"],
          framing: matched["framing"]
        )
        updated += 1
      end
    end
    updated
  end
end
