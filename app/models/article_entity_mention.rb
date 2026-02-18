# Join: links an ArticleAnalysis to an Entity.
# role: "mentioned" (referenced), "subject" (article is about them), "source" (used as data source)

class ArticleEntityMention < ApplicationRecord
  belongs_to :article_analysis
  belongs_to :entity

  validates :article_analysis_id, uniqueness: { scope: :entity_id }
end
