class CreateBundleMergeGroups < ActiveRecord::Migration[8.0]
  def change
    create_table :bundle_merge_groups do |t|
      t.references :anchor_post, null: false, foreign_key: { to_table: :posts }
      t.string :status, null: false, default: "pending"
      t.float :similarity_score
      t.datetime :merged_at
      t.references :merged_by, foreign_key: { to_table: :users }, null: true
      t.datetime :dismissed_at
      t.references :dismissed_by, foreign_key: { to_table: :users }, null: true
      t.timestamps
    end

    add_index :bundle_merge_groups, :status

    create_table :bundle_merge_candidates do |t|
      t.references :bundle_merge_group, null: false, foreign_key: true
      t.references :content_bundle, null: false, foreign_key: true
      t.float :similarity_score
      t.string :status, null: false, default: "pending"
      t.timestamps
    end

    add_index :bundle_merge_candidates,
              [:bundle_merge_group_id, :content_bundle_id],
              unique: true, name: "idx_merge_candidates_group_bundle"
  end
end
