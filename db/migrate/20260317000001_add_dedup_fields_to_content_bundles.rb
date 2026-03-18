class AddDedupFieldsToContentBundles < ActiveRecord::Migration[8.0]
  def change
    add_reference :content_bundles, :merged_into,
                  foreign_key: { to_table: :content_bundles }, null: true

    add_column :content_bundles, :merged_at, :datetime

    add_column :content_bundles, :merge_candidate_bundle_id, :bigint
    add_column :content_bundles, :merge_candidate_at, :datetime
    add_column :content_bundles, :merge_candidate_reason, :text

    add_index :content_bundles, :merge_candidate_bundle_id,
              where: "merge_candidate_bundle_id IS NOT NULL",
              name: "idx_bundles_merge_candidates"

    add_foreign_key :content_bundles, :content_bundles,
                    column: :merge_candidate_bundle_id
  end
end
