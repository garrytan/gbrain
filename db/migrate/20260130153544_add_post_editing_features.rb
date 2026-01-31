class AddPostEditingFeatures < ActiveRecord::Migration[8.1]
  def change
    # Revision instructions - editorial direction stored per-post
    add_column :posts, :revision_instructions, :jsonb, default: []

    # Pending content additions (processed on regenerate)
    add_column :posts, :pending_content_urls, :jsonb, default: []

    # Associated bundles (from GL post links)
    create_table :post_bundle_associations do |t|
      t.references :post, null: false, foreign_key: true
      t.references :content_bundle, null: false, foreign_key: true
      t.timestamps
    end
    add_index :post_bundle_associations, [:post_id, :content_bundle_id], unique: true, name: "idx_post_bundle_assoc_unique"
  end
end
