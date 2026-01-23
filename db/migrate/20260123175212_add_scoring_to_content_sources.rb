class AddScoringToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_reference :content_sources, :organization, null: true, foreign_key: true
    add_column :content_sources, :affinity_score, :integer, default: nil
    add_column :content_sources, :affinity_reasoning, :text
    add_column :content_sources, :scored_at, :datetime
    add_index :content_sources, :affinity_score
  end
end
