# Join: links an ArticleAnalysis to a Figure.
# role: "quoted" (directly quoted), "mentioned" (referenced), "subject" (article is about them)
#
# Sentiment columns (denormalized from ArticleAnalysis.figure_sentiments JSONB):
#   sentiment: positive/negative/neutral
#   intensity: 1-5
#   evidence:  key sentence(s) explaining the sentiment
#   framing:   protagonist/villain/neutral_subject

class ArticleFigureMention < ApplicationRecord
  # == Data Documentation ==
  # ArticleFigureMention.
  #
  # == Key Columns ==
  # article_analysis_id: integer.
  # figure_id: integer.
  # role: string (nullable).
  # sentiment: string (nullable).
  # intensity: integer (nullable).
  # evidence: text (nullable).
  # framing: string (nullable).

  belongs_to :article_analysis
  belongs_to :figure

  validates :article_analysis_id, uniqueness: { scope: :figure_id }
  FRAMINGS = %w[protagonist villain neutral_subject].freeze

  validates :sentiment, inclusion: { in: %w[positive negative neutral], allow_nil: true }
  validates :framing, inclusion: { in: FRAMINGS, allow_nil: true }
  validates :intensity, numericality: { in: 1..5, allow_nil: true }

  # ─────────────────────────────────────────────────────────
  # Backfill: populate sentiment columns from JSONB
  # ─────────────────────────────────────────────────────────

  def self.backfill_sentiments!
    updated = 0
    ArticleAnalysis.where(status: "completed").where.not(figure_sentiments: nil).find_each do |analysis|
      sentiments = analysis.figure_sentiments
      next unless sentiments.is_a?(Array) && sentiments.any?

      analysis.article_figure_mentions.includes(:figure).find_each do |mention|
        matched = MentionExtractor.match_sentiment(sentiments, mention.figure.canonical_name)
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
