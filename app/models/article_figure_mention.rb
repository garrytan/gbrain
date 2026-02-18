# Join: links an ArticleAnalysis to a Figure.
# role: "quoted" (directly quoted), "mentioned" (referenced), "subject" (article is about them)

class ArticleFigureMention < ApplicationRecord
  belongs_to :article_analysis
  belongs_to :figure

  validates :article_analysis_id, uniqueness: { scope: :figure_id }
end
