class AddV2AnalysisColumns < ActiveRecord::Migration[8.0]
  def change
    add_column :article_analyses, :violation_scores, :jsonb, default: {}
    add_column :article_analyses, :figure_sentiments, :jsonb, default: []
    add_column :article_analyses, :topic_tags, :jsonb, default: []
    add_column :article_analyses, :implied_beliefs, :jsonb, default: []
    add_column :article_analyses, :bias_sub_scores, :jsonb, default: {}
    add_column :article_analyses, :quality_sub_scores, :jsonb, default: {}
  end
end
