# Adds columns to support the Commentary Quality Detector alongside the
# existing News Bias Detector. In dual-scan mode, both sets of columns
# are populated for the same ArticleAnalysis record.
#
# Column semantics by analysis_mode:
#
#                     News Mode    Commentary Mode    Dual Mode
#                     ─────────    ───────────────    ─────────
#   bias_score        populated    nil                populated
#   quality_score     populated    nil                populated
#   violation_scores  populated    nil                populated
#   commentary_*      nil          populated          populated
#   article_type      populated    populated          populated
#
class AddCommentaryAnalysisColumns < ActiveRecord::Migration[8.0]
  def change
    add_column :article_analyses, :analysis_mode, :string, default: "news"
    add_column :article_analyses, :commentary_violation_scores, :jsonb
    add_column :article_analyses, :commentary_quality_sub_scores, :jsonb
    add_column :article_analyses, :commentary_quality_score, :integer

    add_index :article_analyses, :analysis_mode
  end
end
