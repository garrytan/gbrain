class CreateDedupMergeLogs < ActiveRecord::Migration[8.1]
  def change
    create_table :dedup_merge_logs do |t|
      t.references :source_bundle, null: false, foreign_key: { to_table: :content_bundles }
      t.references :target_bundle, null: false, foreign_key: { to_table: :content_bundles }
      t.string :action, null: false  # "merged", "flagged"
      t.float :similarity_score
      t.float :overlap_ratio
      t.float :cosine_distance
      t.text :reason
      t.json :copied_source_ids     # array of ContentSource IDs copied (for undo)
      t.json :common_source_ids     # array of sources excluded by commonality weighting
      t.timestamps
    end

    # t.references already creates index on source_bundle_id and target_bundle_id
    add_index :dedup_merge_logs, :created_at  # for dashboard date range
  end
end
